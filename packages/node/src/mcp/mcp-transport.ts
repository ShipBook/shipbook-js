import { randomUUID } from 'crypto';
import type { RequestContext } from '@shipbook/core';
import { RequestKind, RequestOutcome } from '@shipbook/core';
import { requestContext } from '../context/request-context';
import { isHttpRequest, jsonRpcOperation, openRequest } from '../middleware/request-events';

type JsonRpcId = string | number;

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method?: string;
  params?: Record<string, unknown>;
  error?: { code: number };
}

type OnMessage = (message: JsonRpcMessage, extra?: unknown) => void;

// The MCP SDK Transport members this needs (@modelcontextprotocol/sdk 1.26); onmessage is intercepted by property, so it stays out to keep the SDK's generic onmessage assignable.
export interface McpTransport {
  send(message: JsonRpcMessage, options?: unknown): Promise<void>;
  sessionId?: string;
  onclose?: () => void;
}

// Instruments an MCP transport in place: each incoming JSON-RPC request becomes a request of this connection's session, ended by its response, the client's cancellation or the close of the connection.
export function instrumentMcpTransport<T extends McpTransport>(transport: T): T {
  const session: RequestContext = {
    sessionId: transport.sessionId ?? randomUUID(),
    startTime: new Date(),
    isBackground: false
  };
  const pending = new Map<unknown, (outcome: RequestOutcome, errorCode?: number) => void>();
  const endCall = (id: unknown, outcome: RequestOutcome, errorCode?: number) => {
    const end = pending.get(id);
    pending.delete(id);
    end?.(outcome, errorCode);
  };

  // Streamable HTTP answers on the HTTP request that brought the call; SSE doesn't (its POST ends at once with a 202).
  const answersOnHttpRequest = 'handleRequest' in transport;

  // Wrapped when set, not when read: the MCP Protocol calls the handler it found from the one it installs.
  const intercept = <H>(name: 'onmessage' | 'onclose', wrap: (handler?: H) => H | undefined) => {
    const setter = inheritedSetter(transport, name);
    let current: H | undefined;
    const install = (handler?: H) => {
      current = wrap(handler);
      // Streamable HTTP reads its handlers from an inner transport, which only its own setter reaches.
      setter?.call(transport, current);
    };
    install((transport as { onmessage?: H, onclose?: H })[name]);
    Object.defineProperty(transport, name, { configurable: true, get: () => current, set: install });
  };

  intercept<OnMessage>('onmessage', handler => handler && ((message, extra) => {
    // The MCP SDK sends no response to a call the client cancelled.
    if (message.method === 'notifications/cancelled') endCall(message.params?.requestId, RequestOutcome.Cancelled);
    // Responses to the server's own requests, and notifications (no id), aren't requests made to it.
    if (message.method === undefined || message.id === undefined) return handler(message, extra);
    // Already open: an earlier handler, called from the one installed over it.
    if (pending.has(message.id)) return handler(message, extra);
    // The Express middleware or Nest interceptor already records this call.
    if (answersOnHttpRequest && isHttpRequest(requestContext.get())) return handler(message, extra);
    const { ctx, end } = openRequest(session, RequestKind.Rpc, jsonRpcOperation(message));
    pending.set(message.id, end);
    requestContext.enter(ctx, () => handler(message, extra));
  }));

  intercept<() => void>('onclose', handler => () => {
    for (const id of pending.keys()) endCall(id, RequestOutcome.Cancelled);
    handler?.();
  });

  const send = transport.send.bind(transport);
  transport.send = (message, options) => {
    if (message.method === undefined && message.id !== undefined) {
      endCall(message.id, message.error ? RequestOutcome.Error : RequestOutcome.Ok, message.error?.code);
    }
    return send(message, options);
  };
  return transport;
}

function inheritedSetter(target: object, name: string) {
  for (let owner = target; owner; owner = Object.getPrototypeOf(owner)) {
    const property = Object.getOwnPropertyDescriptor(owner, name);
    if (property) return property.set;
  }
}
