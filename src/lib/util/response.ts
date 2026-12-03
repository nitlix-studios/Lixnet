import type { LixnetSerializer } from "../serializer";

export type CookieBaseOptions = {
    domain?: string;
    path?: string;
    httpOnly?: boolean;
    secure?: boolean;
    sameSite?: 'lax' | 'strict' | 'none';
};

export type CookieFullOptions = CookieBaseOptions & {
    maxAge?: number;
};

// RFC 6265 cookie-name token characters.
const COOKIE_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const COOKIE_ATTRIBUTE_PATTERN = /[;\r\n]/;

function assertCookie(cookieName: string, options?: CookieBaseOptions): void {
    if (!COOKIE_NAME_PATTERN.test(cookieName)) {
        throw new Error(`Invalid cookie name: ${JSON.stringify(cookieName)}`);
    }
    if (options?.domain && COOKIE_ATTRIBUTE_PATTERN.test(options.domain)) {
        throw new Error("Cookie domain contains invalid characters");
    }
    if (options?.path && COOKIE_ATTRIBUTE_PATTERN.test(options.path)) {
        throw new Error("Cookie path contains invalid characters");
    }
}

export class LixnetResponse {
    /** Raw data as staged (not yet encoded); `undefined` until a handler returns or calls `data()`. */
    public responseData: any = undefined;
    public responseError: string | null = null;
    /** Extra error information, only sent when the server has `exposeErrors` enabled. */
    public responseErrorDetail: string | null = null;
    /** Error code sent as `code`; derived from the status when not set. */
    public responseErrorCode: string | null = null;
    /** Data sent with the error as `data` (encoded with the serializer, if any, when the body is built). */
    public responseErrorData: unknown = undefined;
    public responseCode: number = 0;
    public responseHeaders: Record<string, string> = {};
    public responseHeaderDeletes: Set<string> = new Set();
    public responseCookies: Record<string, {
        type: "value" | "delete";
        value?: string;
        options?: CookieFullOptions;
    }> = {};

    /** The server's serializer: the body helpers in `getDefaultFormatter.ts` encode `data` with it. */
    public serializer?: LixnetSerializer;
    /**
     * Set once a stream frame has been written: only the first frame echoes the serializer's name.
     * Flipped by `streamFrame`/`errorFrame` themselves; plain JSON bodies always echo it.
     */
    public serializerEchoed = false;

    public constructor({
        formatter,
        serializer,
    }: {
        formatter: (this: LixnetResponse) => Response;
        serializer?: LixnetSerializer;
    }) {
        this.format = formatter;
        this.serializer = serializer;
    }

    public data(data: any): void {
        this.responseData = data;
    }

    public header(headerName: string, headerValue: string): void {
        this.responseHeaders[headerName] = headerValue;
        this.responseHeaderDeletes.delete(headerName.toLowerCase());
    }

    public deleteHeader(headerName: string): void {
        delete this.responseHeaders[headerName];
        delete this.responseHeaders[headerName.toLowerCase()];
        this.responseHeaderDeletes.add(headerName.toLowerCase());
    }

    /**
     * Turns the response into an error. Prefer throwing a `LixnetError` from the handler; this is
     * for staging one without throwing. A string second argument is the `detail` (legacy form).
     */
    public error(
        error: string,
        options?: string | { code?: string; data?: unknown; detail?: string }
    ): void {
        const { code, data, detail } =
            typeof options === "string" ? { detail: options } : (options ?? {});
        this.responseError = error;
        this.responseErrorCode = code ?? null;
        this.responseErrorData = data;
        this.responseErrorDetail = detail ?? null;
    }

    public code(code: number): void {
        this.responseCode = code;
    }

    public headers(headers: Record<string, string>): void {
        for (const [headerName, headerValue] of Object.entries(headers)) {
            this.header(headerName, headerValue);
        }
    }

    public cookie(cookieName: string, cookieValue: string, cookieOptions?: CookieFullOptions): void {
        assertCookie(cookieName, cookieOptions);
        this.responseCookies[cookieName] = {
            type: "value",
            value: cookieValue,
            options: cookieOptions,
        };
    }

    public deleteCookie(cookieName: string, options?: CookieBaseOptions): void {
        assertCookie(cookieName, options);
        this.responseCookies[cookieName] = {
            type: "delete",
            options,
        };
    }

    public format: (this: LixnetResponse) => Response;

    public setFormatter(formatter: (this: LixnetResponse) => Response): void {
        this.format = formatter;
    }
}