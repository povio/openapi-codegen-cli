import { ValidationErrorType } from "@/generators/types/validation";

export const VALIDATION_ERROR_TYPE_TITLE: Record<ValidationErrorType, string> = {
  "invalid-schema": "Invalid OpenAPI Schemas",
  "invalid-operation-id": "Invalid Operation IDs",
  "missing-path-parameter": "Missing Path Parameters",
  "not-allowed-inline-enum": "Not Allowed Inline Enums",
  "not-allowed-circular-schema": "Not Allowed Circular Schemas",
  "missing-acl-condition-property": "Missing x-acl Condition Properties",
  "missing-status-code": "Missing HTTP Status Codes",
  "invalid-status-code": "Invalid HTTP Status Codes",
  "multiple-success-status-codes": "Multiple Success HTTP Status Codes",
};
