// With <3 by https://nitlix.com

import LixnetServer from "./lib/server";
import LixnetClient from "./lib/client";
import LixnetPeer from "./lib/peer";
import LixnetPeerEvents from "./lib/peerevents";
import LixnetStreamServer from "./lib/streamserver";
import LixnetStreamClient from "./lib/streamclient";
import { LixnetResponse } from "./lib/util/response";
import { LixnetError, LIXNET_ERROR_STATUS } from "./lib/error";
import { lixnetMiddleware } from "./lib/middleware";
import { lixnetJSON } from "./lib/serializer";
import {
    dataBody as lixnetDataBody,
    errorBody as lixnetErrorBody,
    buildResponseHeaders as lixnetResponseHeaders,
} from "./lib/util/getDefaultFormatter";

export {
    LixnetServer,
    LixnetClient,
    LixnetPeer,
    LixnetPeerEvents,
    LixnetStreamServer,
    LixnetStreamClient,
    LixnetResponse,
    LixnetError,
    LIXNET_ERROR_STATUS,
    lixnetMiddleware,
    lixnetJSON,
    lixnetDataBody,
    lixnetErrorBody,
    lixnetResponseHeaders,
};
export type {
    LixnetMiddleware,
    LixnetMiddlewareOptions,
    LixnetMiddlewareResult,
    LixnetMiddlewareContext,
    LixnetNext,
} from "./lib/middleware";
export type { LixnetSerializer } from "./lib/serializer";
export type { ErrorBody as LixnetErrorBody } from "./lib/util/getDefaultFormatter";
export type { LixnetErrorCode, LixnetIssue } from "./lib/error";
export type {
    LixnetRoute,
    LixnetRoutes,
    LixnetRouteDefinitions,
    LixnetRoutesFromDefinitions,
    LixnetRouteDefinitionInput,
    LixnetRoutesOption,
    LixnetRouteUses,
    InferLixnetEvents,
} from "./lib/router";
export type {
    LixnetCookies,
    LixnetHeaders,
    LixnetRequest,
    ReadonlyHeaders,
    ReadonlyRequestCookies,
    RequestCookie,
} from "./lib/util/request";
export type {
    LXN_ServerClient_EventType,
    LXNServerHandler,
    FunctionInput,
    LXN_ServerClient_Request,
    LixnetServerInjections,
    LXNStreamEmitter,
    LXNCallArgs,
    LixnetFetch,
    LixnetClientOptions,
    LixnetStreamInjections,
} from "./lib/types";
export type { LixnetPeerInjections } from "./lib/peerevents";
export type { LixnetPeerCallOptions } from "./lib/peer";
export type { LXNStreamCallOptions, LixnetStreamCaller } from "./lib/streamclient";
export type { LixnetCaller } from "./lib/client";
export type { LixnetServerBaseOptions } from "./lib/serverbase";
export type { LixnetCorsOptions } from "./lib/util/cors";
export type { StandardSchemaV1 } from "./lib/standardschema";
