import { EventEmitter } from 'events';
import type { ServerResponse } from 'http';
import { logManager, RequestEvent, RequestEventPhase, RequestKind, RequestOutcome, BaseLog } from '@shipbook/core';
import { instrumentMcpTransport } from '../src/mcp/mcp-transport';
import { runInRequest, trackRequest } from '../src/middleware/request-events';
import { requestContext } from '../src/context/request-context';

// Shaped like @modelcontextprotocol/sdk 1.26's JSONRPCMessage and Transport (generic onmessage included), so this also checks assignability.
type Params = { [key: string]: unknown, _meta?: { progressToken?: string | number } };
type JSONRPCMessage =
  | { jsonrpc: '2.0', id: string | number, method: string, params?: Params }
  | { jsonrpc: '2.0', method: string, params?: Params }
  | { jsonrpc: '2.0', id: string | number, result: Record<string, unknown> }
  | { jsonrpc: '2.0', id: string | number, error: { code: number, message: string, data?: unknown } };

class StdioServerTransport {
  sent: JSONRPCMessage[] = [];
  sessionId?: string;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: { authInfo?: unknown }) => void;
  async start() {}
  async close() { this.onclose?.(); }
  async send(message: JSONRPCMessage, _options?: { relatedRequestId?: string | number }) { this.sent.push(message); }
  receive(message: JSONRPCMessage) { this.onmessage?.(message); }
}

// As the SDK's StreamableHTTPServerTransport: the handlers are prototype accessors that forward to an inner transport, the one that reads them.
class StreamableHTTPServerTransport {
  inner = new StdioServerTransport();
  get sessionId() { return this.inner.sessionId; }
  set onclose(handler: (() => void) | undefined) { this.inner.onclose = handler; }
  get onclose() { return this.inner.onclose; }
  set onmessage(handler: ((message: JSONRPCMessage, extra?: { authInfo?: unknown }) => void) | undefined) { this.inner.onmessage = handler; }
  get onmessage() { return this.inner.onmessage; }
  async start() {}
  async close() { return this.inner.close(); }
  async send(message: JSONRPCMessage, options?: { relatedRequestId?: string | number }) { return this.inner.send(message, options); }
  async handleRequest(message: JSONRPCMessage) { this.inner.receive(message); }
}

describe('MCP transport', () => {
  let pushed: { log: BaseLog, requestId?: string, sessionId?: string }[];

  beforeEach(() => {
    pushed = [];
    jest.spyOn(logManager, 'startRequest').mockImplementation(() => {});
    jest.spyOn(logManager, 'push').mockImplementation((log) => {
      const ctx = requestContext.get();
      pushed.push({ log, requestId: ctx?.requestId, sessionId: ctx?.sessionId });
    });
  });

  afterEach(() => jest.restoreAllMocks());

  // The MCP Protocol installs its handler after the transport is wrapped, as server.connect() does.
  function connect() {
    const transport = instrumentMcpTransport(new StdioServerTransport());
    const handled: { requestId?: string }[] = [];
    transport.onmessage = (message) => {
      handled.push({ requestId: requestContext.get()?.requestId });
      if ('id' in message && 'method' in message) logManager.push(new RequestEvent(RequestEventPhase.Start, RequestKind.Rpc)); // a log the tool writes
    };
    return { transport, handled };
  }

  const ends = () => pushed.filter(p => (p.log as RequestEvent).event === RequestEventPhase.End);

  it('reads a tool call as a request of the connection, ended by its response', async () => {
    const { transport, handled } = connect();
    transport.receive({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get-logs' } });
    await transport.send({ jsonrpc: '2.0', id: 7, result: {} });

    const [start, toolLog, end] = pushed;
    expect(start.log).toMatchObject({ event: RequestEventPhase.Start, kind: RequestKind.Rpc, operation: 'tools/call get-logs' });
    expect(handled[0].requestId).toBe(start.requestId);
    expect(toolLog.requestId).toBe(start.requestId);
    expect(end.log).toMatchObject({ event: RequestEventPhase.End, kind: RequestKind.Rpc, outcome: RequestOutcome.Ok, startOrderId: start.log.orderId });
    expect(end.requestId).toBe(start.requestId);
    expect(transport.sent).toHaveLength(1);
  });

  it('ends a request answered with a JSON-RPC error as an error, keeping its code', async () => {
    const { transport } = connect();
    transport.receive({ jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'get-logs' } });
    await transport.send({ jsonrpc: '2.0', id: 'a', error: { code: -32602, message: 'Invalid params' } });

    expect(pushed[pushed.length - 1].log).toMatchObject({ event: RequestEventPhase.End, outcome: RequestOutcome.Error, errorCode: -32602 });
  });

  it('keeps every request of one connection in one session, and notifications out of requests', async () => {
    const { transport, handled } = connect();
    transport.receive({ jsonrpc: '2.0', method: 'notifications/initialized' });
    transport.receive({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    transport.receive({ jsonrpc: '2.0', id: 2, method: 'tools/list' });

    expect(handled[0].requestId).toBeUndefined();
    const starts = pushed.filter(p => (p.log as RequestEvent).operation === 'tools/list');
    expect(starts).toHaveLength(2);
    expect(starts[0].sessionId).toBe(starts[1].sessionId);
    expect(starts[0].requestId).not.toBe(starts[1].requestId);
  });

  it('ends a call the client cancels once, as cancelled, in its own request', async () => {
    const { transport, handled } = connect();
    transport.receive({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'get-logs' } });
    transport.receive({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get-alerts' } });
    transport.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0, reason: 'timeout' } });
    await transport.send({ jsonrpc: '2.0', id: 0, result: {} }); // a server may answer anyway

    const start = pushed.find(p => (p.log as RequestEvent).operation === 'tools/call get-logs')!;
    expect(ends()).toHaveLength(1);
    expect(ends()[0].log).toMatchObject({ operation: 'tools/call get-logs', outcome: RequestOutcome.Cancelled, startOrderId: start.log.orderId });
    expect(ends()[0].requestId).toBe(start.requestId);
    expect(handled).toHaveLength(3);
    expect(transport.sent).toHaveLength(1);
  });

  it('ignores a cancellation of a call that was already answered', async () => {
    const { transport } = connect();
    transport.receive({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await transport.send({ jsonrpc: '2.0', id: 1, result: {} });
    transport.receive({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } });

    expect(ends().map(p => (p.log as RequestEvent).outcome)).toEqual([RequestOutcome.Ok]);
  });

  it('ends every call still open when the connection closes, before the close handlers run', async () => {
    const raw = new StdioServerTransport();
    const endsAtClose: Record<string, number> = {};
    raw.onclose = () => { endsAtClose.app = ends().length; };
    const transport = instrumentMcpTransport(raw);
    transport.onmessage = () => {};
    // As the MCP Protocol's connect() does: keep the handler that was there, and call it from its own.
    const previous = transport.onclose;
    transport.onclose = () => { previous?.(); endsAtClose.protocol = ends().length; };
    transport.receive({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    transport.receive({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get-logs' } });
    transport.receive({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get-alerts' } });
    await transport.send({ jsonrpc: '2.0', id: 1, result: {} });
    await transport.close();
    await transport.close();

    expect(ends().map(p => (p.log as RequestEvent).outcome)).toEqual([RequestOutcome.Ok, RequestOutcome.Cancelled, RequestOutcome.Cancelled]);
    expect(endsAtClose).toEqual({ app: 3, protocol: 3 });
  });

  it('ends open calls on a transport nobody set a close handler on', async () => {
    const { transport } = connect();
    transport.receive({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await transport.close();

    expect(ends().map(p => (p.log as RequestEvent).outcome)).toEqual([RequestOutcome.Cancelled]);
  });

  it('opens one request for a call that also reaches a handler set before the MCP Protocol connected', async () => {
    const raw = new StdioServerTransport();
    const calls: string[] = [];
    raw.onmessage = () => { calls.push('app'); };
    const transport = instrumentMcpTransport(raw);
    const previous = transport.onmessage;
    transport.onmessage = (message) => { previous?.(message); calls.push('protocol'); };
    transport.receive({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    await transport.send({ jsonrpc: '2.0', id: 1, result: {} });

    expect(calls).toEqual(['app', 'protocol']);
    expect(pushed.map(p => (p.log as RequestEvent).event)).toEqual([RequestEventPhase.Start, RequestEventPhase.End]);
  });

  describe('whose handlers are accessors (Streamable HTTP)', () => {
    const call: JSONRPCMessage = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get-logs' } };

    function connectHttp() {
      const transport = instrumentMcpTransport(new StreamableHTTPServerTransport());
      const handled: { requestId?: string }[] = [];
      transport.onmessage = () => { handled.push({ requestId: requestContext.get()?.requestId }); };
      return { transport, handled };
    }

    it('delivers each call to the server and records it', async () => {
      const { transport, handled } = connectHttp();
      await transport.handleRequest(call);
      await transport.send({ jsonrpc: '2.0', id: 1, result: {} });

      expect(handled).toEqual([{ requestId: pushed[0].requestId }]);
      expect(handled[0].requestId).toBeDefined();
      expect(pushed.map(p => (p.log as RequestEvent).event)).toEqual([RequestEventPhase.Start, RequestEventPhase.End]);
      expect(pushed[1].log).toMatchObject({ kind: RequestKind.Rpc, operation: 'tools/call get-logs', outcome: RequestOutcome.Ok });
      expect(transport.inner.sent).toHaveLength(1);
    });

    it('ends open calls when it closes, and calls the close handler once', async () => {
      const { transport } = connectHttp();
      const closed = jest.fn();
      const previous = transport.onclose;
      transport.onclose = () => { previous?.(); closed(); };
      await transport.handleRequest(call);
      await transport.close();

      expect(ends().map(p => (p.log as RequestEvent).outcome)).toEqual([RequestOutcome.Cancelled]);
      expect(closed).toHaveBeenCalledTimes(1);
    });

    // As the Express middleware and the Nest interceptor do around the route.
    function inHttpRequest(fn: () => void) {
      const ctx = { sessionId: 'http-session', requestId: 'http-request', startTime: new Date() };
      requestContext.enter(ctx, () => {
        const start = new RequestEvent(RequestEventPhase.Start, RequestKind.Http, 'POST', '/mcp');
        trackRequest(ctx, new EventEmitter() as ServerResponse, start, () => '/mcp', () => call);
        fn();
      });
    }

    it('leaves a call to the HTTP request that already records it', async () => {
      const { transport, handled } = connectHttp();
      inHttpRequest(() => transport.handleRequest(call));
      await transport.send({ jsonrpc: '2.0', id: 1, result: {} });

      expect(handled).toEqual([{ requestId: 'http-request' }]);
      expect(pushed.map(p => (p.log as RequestEvent).kind)).toEqual([RequestKind.Http]);
    });

    it('still records a call of an SSE transport, whose HTTP request ends before the call does', async () => {
      const { transport } = connect();
      inHttpRequest(() => transport.receive(call));
      await transport.send({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid params' } });

      expect(ends()).toHaveLength(1);
      expect(ends()[0].log).toMatchObject({ kind: RequestKind.Rpc, outcome: RequestOutcome.Error, errorCode: -32602 });
    });
  });
});

describe('runInRequest', () => {
  let pushed: { log: BaseLog, requestId?: string }[];

  beforeEach(() => {
    pushed = [];
    jest.spyOn(logManager, 'push').mockImplementation((log) => { pushed.push({ log, requestId: requestContext.get()?.requestId }); });
  });

  afterEach(() => jest.restoreAllMocks());

  it('runs the work as one request of the background session and ends ok', async () => {
    const result = await runInRequest(RequestKind.Rpc, 'process order', async () => requestContext.get());

    expect(result?.requestId).toBeDefined();
    expect(result?.sessionId).toBe(requestContext.background.sessionId);
    expect(pushed.map(p => (p.log as RequestEvent).event)).toEqual([RequestEventPhase.Start, RequestEventPhase.End]);
    expect(pushed[1].log).toMatchObject({ outcome: RequestOutcome.Ok, operation: 'process order' });
    expect(pushed[1].requestId).toBe(result?.requestId);
  });

  it('ends with an error and rethrows when the work fails', async () => {
    await expect(runInRequest(RequestKind.Rpc, 'process order', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(pushed[1].log).toMatchObject({ event: RequestEventPhase.End, outcome: RequestOutcome.Error });
  });
});
