//! YAML parsing. Large block-style documents are cut into groups of mapping entries along their
//! indentation, the groups are parsed on the render pool, and the results are joined in source
//! order. Anything the splitter does not recognise is parsed sequentially instead.

use std::ops::Range;

use rayon::prelude::*;

use crate::json::{Map, Value};

/// Below this, splitting the document costs more than it saves.
const PARALLEL_PARSE_MIN_BYTES: usize = 128 * 1024;
/// Entries are grouped until a group reaches this size; one group is one parse task.
const GROUP_BYTES: usize = 8 * 1024;
/// A `key:` entry at least this large is split into its own entries (`paths`, `components`,
/// `components.schemas`, ...).
const NESTED_MIN_BYTES: usize = 6 * GROUP_BYTES;
const MAX_DEPTH: usize = 3;

pub fn parse(source: &str) -> Result<Value, Box<dyn std::error::Error>> {
    if source.len() >= PARALLEL_PARSE_MIN_BYTES
        && let Some(document) = parse_in_parallel(source)
    {
        return Ok(document);
    }
    Ok(serde_yaml::from_str(source)?)
}

enum Piece {
    /// Whole entries of one mapping, parsed as a document of their own.
    Group(Range<usize>),
    /// A `key:` line whose nested mapping is split further.
    Nested { key: String, children: Vec<Piece> },
}

/// Returns `None` whenever the result could differ from a sequential parse: the caller then
/// parses sequentially, which also reports the parser's own errors.
fn parse_in_parallel(source: &str) -> Option<Value> {
    // Anchors are usually defined in one group and used in another, so such a document cannot be
    // split; skip the attempt instead of failing halfway through it.
    if may_have_anchors(source) || has_unusual_line_breaks(source) {
        return None;
    }
    // A bare document start marker changes nothing.
    let start = ["---\n", "---\r\n"]
        .iter()
        .find(|marker| source.starts_with(**marker))
        .map_or(0, |marker| marker.len());
    let pieces = split(source, start..source.len(), 0)?;
    let mut groups = Vec::new();
    collect_groups(&pieces, &mut groups);
    if groups.len() < 2 {
        return None;
    }
    // An alias to an anchor in another group, or a scalar or flow collection cut in two, fails
    // here and sends the whole document down the sequential path.
    let parse_group = |range: &Range<usize>| -> Option<Map<String, Value>> {
        match serde_yaml::from_str::<Value>(&source[range.clone()]).ok()? {
            Value::Object(map) => Some(*map),
            _ => None,
        }
    };
    let parsed: Vec<Option<Map<String, Value>>> =
        crate::render_pool::install(|| groups.par_iter().map(parse_group).collect())
            .unwrap_or_else(|_| groups.iter().map(parse_group).collect());
    let mut parsed = parsed.into_iter();
    assemble(pieces, &mut parsed).map(|map| Value::Object(Box::new(map)))
}

/// Whether the document may define an anchor: `&name` at the start of a node. Text that merely
/// looks like one only costs the sequential parse. `generate.runner.ts` mirrors this check.
fn may_have_anchors(source: &str) -> bool {
    let bytes = source.as_bytes();
    memchr::memchr_iter(b'&', bytes).any(|index| {
        let before = index.checked_sub(1).map(|previous| bytes[previous]);
        let after = bytes.get(index + 1);
        matches!(
            before,
            None | Some(b' ' | b'\t' | b'\n' | b'\r' | b'[' | b'{' | b',')
        ) && after.is_some_and(|byte| !byte.is_ascii_whitespace())
    })
}

/// YAML also breaks lines at a lone carriage return, NEL, LS and PS; the splitter only knows
/// `\n`.
fn has_unusual_line_breaks(source: &str) -> bool {
    let bytes = source.as_bytes();
    memchr::memchr_iter(b'\r', bytes).any(|index| bytes.get(index + 1) != Some(&b'\n'))
        || source.contains(['\u{85}', '\u{2028}', '\u{2029}'])
}

fn collect_groups(pieces: &[Piece], groups: &mut Vec<Range<usize>>) {
    for piece in pieces {
        match piece {
            Piece::Group(range) => groups.push(range.clone()),
            Piece::Nested { children, .. } => collect_groups(children, groups),
        }
    }
}

fn assemble(
    pieces: Vec<Piece>,
    parsed: &mut impl Iterator<Item = Option<Map<String, Value>>>,
) -> Option<Map<String, Value>> {
    let mut map = Map::new();
    for piece in pieces {
        match piece {
            Piece::Group(_) => {
                for (key, value) in parsed.next()?? {
                    map.insert(key, value);
                }
            }
            Piece::Nested { key, children } => {
                let value = Value::Object(Box::new(assemble(children, parsed)?));
                map.insert(key, value);
            }
        }
    }
    Some(map)
}

/// Splits the block mapping in `range` into pieces. Every line indented exactly like the first
/// entry starts a new entry; deeper lines, blank lines and comments belong to the entry above.
fn split(source: &str, range: Range<usize>, depth: usize) -> Option<Vec<Piece>> {
    let bytes = source.as_bytes();
    let mut entry_indent: Option<usize> = None;
    // Start offsets of the lines that open an entry.
    let mut starts: Vec<usize> = Vec::new();
    let mut line_start = range.start;
    while line_start < range.end {
        let line_end = memchr::memchr(b'\n', &bytes[line_start..range.end])
            .map_or(range.end, |offset| line_start + offset + 1);
        let line = &bytes[line_start..line_end];
        let indent = line.iter().take_while(|byte| **byte == b' ').count();
        let content = &line[indent..];
        match content.first() {
            None | Some(b'\n' | b'\r' | b'#') => {}
            Some(b'\t') => return None,
            Some(first) => {
                let entry_indent = *entry_indent.get_or_insert(indent);
                if indent < entry_indent {
                    return None;
                }
                if indent == entry_indent {
                    // Sequences, explicit keys, document markers and directives are not
                    // `key: value` entries.
                    if *first == b'-' && !content.starts_with(b"---") && !starts.is_empty() {
                        // A sequence indented like its key belongs to the entry above.
                    } else if matches!(first, b'-' | b'?' | b'%') || content.starts_with(b"...") {
                        return None;
                    } else {
                        starts.push(line_start);
                    }
                }
            }
        }
        line_start = line_end;
    }
    if starts.is_empty() {
        return None;
    }

    let mut pieces = Vec::new();
    let mut group_start: Option<usize> = None;
    for (index, &start) in starts.iter().enumerate() {
        let end = starts.get(index + 1).copied().unwrap_or(range.end);
        let nested = (end - start >= NESTED_MIN_BYTES && depth < MAX_DEPTH)
            .then(|| nested_piece(source, start..end, depth))
            .flatten();
        if let Some(piece) = nested {
            if let Some(group_start) = group_start.take() {
                pieces.push(Piece::Group(group_start..start));
            }
            pieces.push(piece);
        } else {
            let from = *group_start.get_or_insert(start);
            if end - from >= GROUP_BYTES {
                pieces.push(Piece::Group(from..end));
                group_start = None;
            }
        }
    }
    if let Some(group_start) = group_start {
        pieces.push(Piece::Group(group_start..range.end));
    }
    Some(pieces)
}

/// An entry that is exactly `key:` followed by a nested block mapping.
fn nested_piece(source: &str, entry: Range<usize>, depth: usize) -> Option<Piece> {
    let header_end = entry.start + source[entry.clone()].find('\n')? + 1;
    let header = &source[entry.start..header_end];
    // A `#` may start a comment that hides a value (`key: ~ # note:`).
    if !header.trim_end().ends_with(':') || header.contains('#') {
        return None;
    }
    // The parser decides what the key is (plain, quoted, numeric).
    let key = match serde_yaml::from_str::<Value>(header).ok()? {
        Value::Object(map) if map.len() == 1 => {
            let (key, value) = (*map).into_iter().next()?;
            matches!(value, Value::Null).then_some(key)?
        }
        _ => return None,
    };
    let children = split(source, header_end..entry.end, depth + 1)?;
    Some(Piece::Nested { key, children })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sequential(source: &str) -> Value {
        serde_yaml::from_str(source).unwrap()
    }

    /// A spec large enough to be split at every level.
    fn large_spec() -> String {
        let mut source = String::from(
            "openapi: 3.0.0\n# comment\ninfo:\n  title: \"API: v1\"\n  description: |\n    Block scalar\n\n    key: not a key\n  version: 1.0.0\npaths:\n",
        );
        for index in 0..600 {
            source.push_str(&format!(
                "  /items/{index}/{{id}}:\n    # comment\n    get:\n      operationId: get{index}\n      description: >-\n        Folded text\n        over lines\n      tags: [Items, \"Other\"]\n      parameters:\n      - name: id\n        in: path\n      responses:\n        200:\n          description: 'ok: fine'\n          content:\n            application/json:\n              schema:\n                $ref: '#/components/schemas/Item{index}'\n\n"
            ));
        }
        source.push_str("components:\n  securitySchemes:\n    bearer: { type: http, scheme: bearer }\n  schemas:\n");
        for index in 0..600 {
            source.push_str(&format!(
                "    Item{index}:\n      type: object\n      required:\n        - id\n      properties:\n        id: {{ type: string }}\n        count:\n          type: integer\n          minimum: -5\n          default: 1.5e3\n        flag: {{ type: boolean, default: yes }}\n        kind:\n          enum: [a, 'b', null, ~, 1, true]\n"
            ));
        }
        source.push_str("tags:\n  - name: Items\n");
        source
    }

    #[test]
    fn parallel_parse_matches_sequential() {
        let source = large_spec();
        assert!(source.len() >= PARALLEL_PARSE_MIN_BYTES);
        let document = parse_in_parallel(&source).expect("document is split");
        assert_eq!(document, sequential(&source));
        // Key order is part of the result.
        let keys = |value: &Value| {
            value
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect::<Vec<_>>()
        };
        let expected = sequential(&source);
        assert_eq!(keys(&document), keys(&expected));
        assert_eq!(keys(&document["paths"]), keys(&expected["paths"]));
        assert_eq!(
            keys(&document["components"]["schemas"]),
            keys(&expected["components"]["schemas"])
        );
    }

    #[test]
    fn crlf_and_document_start_match_sequential() {
        let source = large_spec().replace('\n', "\r\n");
        assert_eq!(parse(&source).unwrap(), sequential(&source));
        let source = format!("---\n{}", large_spec());
        assert_eq!(parse(&source).unwrap(), sequential(&source));
    }

    #[test]
    fn anchors_across_groups_fall_back_to_sequential() {
        let source = large_spec()
            .replace(
                "    Item0:\n      type: object",
                "    Item0: &first\n      type: object",
            )
            .replace(
                "    Item599:\n      type: object\n",
                "    Alias: *first\n    Item599:\n      type: object\n",
            );
        assert!(may_have_anchors(&source));
        assert!(parse_in_parallel(&source).is_none());
        assert_eq!(parse(&source).unwrap(), sequential(&source));
    }

    #[test]
    fn anchors_are_detected_wherever_a_node_starts() {
        for text in [
            "a:  &x 1",
            "a: !!str &x 1",
            "a:\n  &x\n  b: 1",
            "[&x 1, *x]",
            "&x a: 1",
        ] {
            assert!(may_have_anchors(text), "{text}");
        }
        for text in ["a: R&D", "a: b & c", "url: /a?b=1&c=2", "a: '&amp;'"] {
            assert!(!may_have_anchors(text), "{text}");
        }
        // The last definition of a reused name wins in a sequential parse.
        let source = large_spec().replace(
            "tags:\n",
            "x-a:  &r {x: 1}\nx-l: [&r 1, *r]\nx-b:  &r {y: 2}\ntags:\n",
        );
        assert_eq!(parse(&source).unwrap(), sequential(&source));
    }

    #[test]
    fn unusual_line_breaks_keep_hidden_entries() {
        let base = large_spec();
        for source in [
            format!("# generated\rx-hidden: 1\n{base}"),
            base.replace("paths:\n", "paths:\n# note\r  /hidden: {}\n"),
            base.replace("paths:\n", "paths:\n# note\u{2028}  /hidden: {}\n"),
        ] {
            assert!(parse_in_parallel(&source).is_none());
        }
    }

    #[test]
    fn unusual_layouts_match_sequential() {
        let base = large_spec();
        let variants = [
            // A quoted scalar continued at the indentation of its key.
            base.replace("  version: 1.0.0\n", "  version: \"1.0\n  .0\"\n"),
            // A flow mapping continued at the indentation of its key.
            base.replace("  version: 1.0.0\n", "  version: {a: 1,\n  b: 2}\n"),
            // A sequence at the indentation of its key.
            base.replace(
                "tags:\n  - name: Items\n",
                "tags:\n- name: Items\nservers:\n- url: /\n",
            ),
            // Duplicate keys, within a group and across groups.
            base.replace("  version: 1.0.0\n", "  version: 1.0.0\n  version: 2.0.0\n"),
            base.replace(
                "paths:\n",
                "paths:\n  /dup:\n    get: {}\n  /dup:\n    post: {}\n",
            ),
            // A comment that hides the value of a `key:` header.
            base.replace("paths:\n", "paths: ~ # routes:\n"),
            // A tab-indented line.
            base.replace("  version: 1.0.0\n", "  version: 1.0.0\n\tx: 1\n"),
            // A multi-document marker in the middle.
            format!("{base}...\n"),
        ];
        for source in variants {
            let expected: Result<Value, _> = serde_yaml::from_str(&source);
            match (parse(&source), expected) {
                (Ok(actual), Ok(expected)) => assert_eq!(actual, expected),
                (Err(_), Err(_)) => {}
                (actual, expected) => panic!(
                    "parallel ok={} sequential ok={}",
                    actual.is_ok(),
                    expected.is_ok()
                ),
            }
        }
    }
}
