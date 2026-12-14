import axios, { AxiosInstance, AxiosRequestConfig, CreateAxiosDefaults } from "axios";
import { z } from "zod";

import { ErrorRethrower, GeneralErrorCodes, SharedErrorHandler } from "./error-handling";
import { RestClient as IRestClient, RequestConfig, RequestInfo, Response } from "./rest-client.types";
import { RestInterceptor } from "./rest-interceptor";

export class RestClient implements IRestClient {
  private readonly client: AxiosInstance;
  private readonly errorHandler: ErrorRethrower;
  private readonly captureRequestStack: boolean;
  private readonly validateResponse: boolean;

  constructor({
    config,
    interceptors,
    errorHandler,
    captureRequestStack,
    validateResponse = true,
  }: {
    config?: CreateAxiosDefaults;
    // Attached with no arguments, so each must take none.
    interceptors?: RestInterceptor<[]>[];
    errorHandler?: ErrorRethrower;
    captureRequestStack?: boolean;
    validateResponse?: boolean;
  } = {}) {
    this.client = axios.create(config);
    this.errorHandler = errorHandler ?? SharedErrorHandler;
    const nodeEnv = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process?.env?.NODE_ENV;
    this.captureRequestStack = captureRequestStack ?? nodeEnv !== "production";
    this.validateResponse = validateResponse;
    this.attachInterceptors(interceptors);
  }

  public attachInterceptors<T extends unknown[]>(interceptors?: RestInterceptor<T>[], ...args: T) {
    if (interceptors != null) {
      interceptors.forEach((interceptor) => this.attachInterceptor(interceptor, ...args));
    }
  }

  public attachInterceptor<T extends unknown[]>(interceptor: RestInterceptor<T>, ...args: T) {
    interceptor.addInterceptor(this.client, ...args);
  }

  public ejectInterceptor<T extends unknown[]>(interceptor: RestInterceptor<T>) {
    interceptor.removeInterceptor(this.client);
  }

  public async get<ZOutput, ECodes extends string = GeneralErrorCodes, IsRawRes extends boolean = false>(
    requestInfo: RequestInfo<ZOutput, ECodes>,
    url: string,
    requestConfig?: AxiosRequestConfig & RequestConfig<IsRawRes>,
  ): Promise<Response<ZOutput, IsRawRes>> {
    return this.makeRequest(requestInfo, { ...requestConfig, method: "get", url });
  }

  public async post<ZOutput, ECodes extends string = GeneralErrorCodes, IsRawRes extends boolean = false>(
    requestInfo: RequestInfo<ZOutput, ECodes>,
    url: string,
    data?: unknown,
    requestConfig?: AxiosRequestConfig & RequestConfig<IsRawRes>,
  ): Promise<Response<ZOutput, IsRawRes>> {
    return this.makeRequest(requestInfo, { ...requestConfig, method: "post", url, data });
  }

  public async patch<ZOutput, ECodes extends string = GeneralErrorCodes, IsRawRes extends boolean = false>(
    requestInfo: RequestInfo<ZOutput, ECodes>,
    url: string,
    data?: unknown,
    requestConfig?: AxiosRequestConfig & RequestConfig<IsRawRes>,
  ): Promise<Response<ZOutput, IsRawRes>> {
    return this.makeRequest(requestInfo, { ...requestConfig, method: "patch", url, data });
  }

  public async put<ZOutput, ECodes extends string = GeneralErrorCodes, IsRawRes extends boolean = false>(
    requestInfo: RequestInfo<ZOutput, ECodes>,
    url: string,
    data?: unknown,
    requestConfig?: AxiosRequestConfig & RequestConfig<IsRawRes>,
  ): Promise<Response<ZOutput, IsRawRes>> {
    return this.makeRequest(requestInfo, { ...requestConfig, method: "put", url, data });
  }

  public async delete<ZOutput, ECodes extends string = GeneralErrorCodes, IsRawRes extends boolean = false>(
    requestInfo: RequestInfo<ZOutput, ECodes>,
    url: string,
    data?: unknown,
    requestConfig?: AxiosRequestConfig & RequestConfig<IsRawRes>,
  ): Promise<Response<ZOutput, IsRawRes>> {
    return this.makeRequest(requestInfo, { ...requestConfig, method: "delete", url, data });
  }

  private async makeRequest<ZOutput, ECodes extends string = GeneralErrorCodes, IsRawRes extends boolean = false>(
    requestInfo: RequestInfo<ZOutput, ECodes>,
    requestConfig: AxiosRequestConfig & RequestConfig<IsRawRes>,
  ): Promise<Response<ZOutput, IsRawRes>> {
    const errorStack = this.captureRequestStack ? new Error().stack : undefined;

    try {
      const { rawResponse, allowInvalidResponseData, validateResponse, ...config } = requestConfig;

      const res = await this.client(config);

      // Axios may expose 204 No Content responses as an empty string.
      // Normalize to undefined before schema validation.
      const responseData = res.status === 204 && res.data === "" ? undefined : res.data;
      const shouldValidate = validateResponse ?? this.validateResponse;
      let resData: ZOutput;
      if (!shouldValidate) {
        resData = responseData as ZOutput;
      } else {
        const parseResult = requestInfo.resSchema.safeParse(responseData);
        if (parseResult.success) {
          resData = parseResult.data;
        } else if (allowInvalidResponseData && config.method === "get") {
          parseResult.error.name = "BE Response schema mismatch - ZodError";
          if (errorStack) {
            parseResult.error.stack = [parseResult.error.stack, ...errorStack.split("\n").slice(2)].join("\n");
          }
          console.error(parseResult.error);
          resData = res.data as ZOutput;
        } else {
          throw parseResult.error;
        }
      }

      return (rawResponse ? { ...res, data: resData } : resData) as Response<ZOutput, IsRawRes>;
    } catch (error) {
      if (error instanceof z.ZodError) {
        error.name = "BE Response schema mismatch - ZodError";
        if (errorStack) {
          error.stack = [error.stack, ...errorStack.split("\n").slice(2)].join("\n");
        }
      }
      const errorHandler = requestInfo.errorHandler ?? this.errorHandler;
      errorHandler.rethrowError(error);
      throw error;
    }
  }
}
