/**
 * @file dot.ts
 * @description DNS over TLS (DoT - RFC 7858) server with TLS SNI Profile routing for Serverfull mode.
 */

import fs from 'node:fs';
import tls from 'node:tls';
import type { Socket } from 'node:net';
import { Buffer } from 'node:buffer';
import { Env, Context, ExecutionContext } from '../types';
import { createServFail, parseDNSQueryFromRaw } from '../utils/dns';
import { pipeline } from '../pipeline';
import { recordActiveConnection, touchProfileAndUserActivity } from '../utils/activeDns';
import { resolveProfileByKey, resolveDefaultProfile } from '../api/doh';
import { resolveUpstreamEndpoint, fetchFromUpstream } from '../pipeline/resolver/transport';
import { DEFAULT_FAIL_OPEN_UPSTREAM } from '../constants/presets';
import { ACCESS_KEY_REGEX } from '../utils/validator';
import { formatDiagnostic, formatPortError } from './format';
import { inspectTlsCertificate, getCertbotCommand, enableCertAutoReload } from './cert';
import { attachGuard, checkRequestHit } from './guard';

export interface DotServerOptions {
  port: number;
  host: string;
  tlsKeyPath: string;
  tlsCertPath: string;
  defaultProfileKey?: string;
  dotDomain?: string;
  env: Env;
}

/** Queries of one connection resolved at the same time; reading pauses while this many are waiting. */
const MAX_DOT_INFLIGHT = 100;
/** Longest wait for clients to close their connection at shutdown before it is cut. */
const DOT_STOP_GRACE_MS = 1000;

export class DotDnsServer {
  private server: tls.Server | null = null;
  private isRunning: boolean = false;
  /** Every accepted TCP connection, including those still in the TLS handshake. */
  private rawSockets = new Set<Socket>();
  /** Established DoT connections. */
  private tlsSockets = new Set<tls.TLSSocket>();

  constructor(private options: DotServerOptions) {}

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const { tlsKeyPath, tlsCertPath, port, host } = this.options;

      if (!tlsKeyPath || !tlsCertPath) {
        console.warn(formatDiagnostic({
          level: 'warning',
          title: 'DoT - TLS Not Configured',
          message: 'TLS key or certificate path not provided. Skipping DoT server startup.',
          solutions: [
            'Set SERVERFULL_TLS_KEY_PATH and SERVERFULL_TLS_CERT_PATH to enable DNS over TLS (DoT).'
          ]
        }));
        resolve();
        return;
      }

      if (!fs.existsSync(tlsKeyPath) || !fs.existsSync(tlsCertPath)) {
        console.warn(formatDiagnostic({
          level: 'warning',
          title: 'DoT - TLS Files Missing',
          message: 'Configured TLS key or certificate files were not found on disk. Skipping DoT server startup.',
          details: [
            `Key path  : ${tlsKeyPath}`,
            `Cert path : ${tlsCertPath}`
          ],
          solutions: [
            'Verify the file paths or generate TLS certificates before enabling DoT.'
          ]
        }));
        resolve();
        return;
      }

      const certInfo = inspectTlsCertificate(tlsCertPath, tlsKeyPath);
      if (!certInfo.isWildcard) {
        console.warn(formatDiagnostic({
          level: 'warning',
          title: 'DoT - Paused (No Wildcard Certificate)',
          message: 'DNS over TLS (DoT) is paused because no valid wildcard certificate (*.domain) was detected.',
          details: [
            'DoT requires a wildcard certificate (*.domain) to securely route queries to specific profiles via TLS SNI (<profileKey>.your.domain).',
            'Accessing default profile without a wildcard certificate has been disabled.'
          ],
          solutions: [
            'Register a wildcard certificate using Certbot via DNS challenge:',
            `  ${getCertbotCommand(this.options.dotDomain)}`,
            'Install the wildcard certificate and restart dns-worker to resume DoT service.'
          ]
        }));
        resolve();
        return;
      }

      try {
        const tlsOptions: tls.TlsOptions = {
          key: fs.readFileSync(tlsKeyPath),
          cert: fs.readFileSync(tlsCertPath),
          ALPNProtocols: ['dot'],
          sessionIdContext: 'dns-worker-dot'
        };

        this.server = tls.createServer(tlsOptions, (socket: tls.TLSSocket) => {
          this.handleConnection(socket);
        });
        this.server.on('connection', (raw: Socket) => {
          this.rawSockets.add(raw);
          raw.once('close', () => this.rawSockets.delete(raw));
        });
        attachGuard(this.server);
        enableCertAutoReload(this.server, tlsCertPath, tlsKeyPath, 'DoT');

        const startupErrorHandler = (err: any) => {
          this.server = null;

          console.error(formatPortError({
            serviceName: 'DNS over TLS (DoT)',
            protocol: 'DoT',
            port,
            err,
            alternateOption: '--dot-port <port> (e.g. --dot-port 8853)',
            disableOption: '--disable-dot'
          }));

          reject(err);
        };

        this.server.once('error', startupErrorHandler);

        this.server.listen(port, host, () => {
          this.server?.removeListener('error', startupErrorHandler);
          this.server?.on('error', (err: Error) => {
            console.error('[DoT] Runtime error:', err);
          });
          this.isRunning = true;
          const domainInfo = this.options.dotDomain ? ` (${this.options.dotDomain})` : '';
          console.log(`[DoT] DNS over TLS listening on tls://${host}:${port}${domainInfo}`);
          resolve();
        });
      } catch (err) {
        console.error('[DoT] Failed to initialize TLS server:', err);
        reject(err);
      }
    });
  }

  private handleConnection(socket: tls.TLSSocket): void {
    this.tlsSockets.add(socket);
    socket.once('close', () => this.tlsSockets.delete(socket));

    // Disable Nagle's algorithm (RFC 7858) and enable TCP keepalive
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 60000);

    const remoteIp = socket.remoteAddress?.replace(/^::ffff:/, '') || '127.0.0.1';
    let buffer = Buffer.alloc(0);

    // Extract profile key from TLS SNI (e.g. "k7d9w2.dns.example.com" -> "k7d9w2")
    const serverName = (socket.servername || '').toLowerCase().trim();
    let candidateKey = '';

    const baseDomain = this.options.dotDomain?.toLowerCase().trim().replace(/^\*\./, '');
    if (baseDomain && serverName) {
      if (serverName === baseDomain) {
        // Direct connection to base domain (single-domain cert or base domain client)
        candidateKey = '';
      } else if (serverName.endsWith('.' + baseDomain)) {
        // Subdomain of base domain: e.g. "k7d9w2.dns.example.com" or "k7d9w2.sub.dns.example.com"
        const prefix = serverName.slice(0, -(baseDomain.length + 1));
        const firstPart = prefix.split('.')[0];
        if (ACCESS_KEY_REGEX.test(firstPart)) {
          candidateKey = firstPart;
        } else if (ACCESS_KEY_REGEX.test(prefix)) {
          candidateKey = prefix;
        }
      }
    }

    if (!candidateKey && serverName) {
      const firstPart = serverName.split('.')[0];
      if (ACCESS_KEY_REGEX.test(firstPart)) {
        candidateKey = firstPart;
      }
    }

    socket.setTimeout(30000, () => {
      socket.destroy();
    });

    socket.on('error', (err: Error) => {
      // Common client disconnection / reset
      if ((err as any).code !== 'ECONNRESET') {
        console.warn(`[DoT] Socket error from ${remoteIp}:`, err.message);
      }
    });

    const MAX_DOT_BUFFER = 65537; // 2-byte length prefix + 65535 max DNS packet (RFC 7858)
    let inFlight = 0;
    let paused = false;

    // Pipelined queries are resolved concurrently (RFC 7766 §6.2.1.1), so a slow one does not hold back the
    // others. Replies may leave in a different order; clients match them by message ID.
    const dispatch = () => {
      while (!socket.destroyed && inFlight < MAX_DOT_INFLIGHT && buffer.length >= 2) {
        const msgLen = buffer.readUInt16BE(0);
        if (buffer.length < 2 + msgLen) {
          // Incomplete message frame, wait for more data
          break;
        }

        const msgPayload = buffer.subarray(2, 2 + msgLen);
        buffer = buffer.subarray(2 + msgLen);

        if (!checkRequestHit(socket.remoteAddress)) {
          socket.destroy();
          return;
        }

        inFlight++;
        this.processQuery(socket, msgPayload, remoteIp, candidateKey)
          .catch((err) => console.error('[DoT] Query processing exception:', err))
          .finally(() => {
            inFlight--;
            dispatch();
          });
      }
      if (socket.destroyed) return;
      const full = inFlight >= MAX_DOT_INFLIGHT;
      if (full === paused) return;
      paused = full;
      if (full) socket.pause();
      else socket.resume();
    };

    socket.on('data', (chunk: Buffer) => {
      if (buffer.length + chunk.length > MAX_DOT_BUFFER) {
        socket.destroy();
        return;
      }
      buffer = Buffer.concat([buffer, chunk]);
      dispatch();
    });
  }

  /** Writes one length-prefixed DNS message, unless the connection is already gone. */
  private sendMessage(socket: tls.TLSSocket, message: Uint8Array): void {
    if (socket.destroyed || !socket.writable) return;
    const frame = Buffer.allocUnsafe(2 + message.length);
    frame.writeUInt16BE(message.length, 0);
    frame.set(message, 2);
    socket.write(frame);
  }

  private async processQuery(
    socket: tls.TLSSocket,
    rawMsg: Uint8Array,
    remoteIp: string,
    sniKey: string
  ): Promise<void> {
    try {
      const query = parseDNSQueryFromRaw(rawMsg);
      if (!query) return;

      const env = this.options.env;
      const ctx: ExecutionContext = {
        waitUntil(promise: Promise<any>) {
          promise.catch((err) => console.error('[DoT Background Task Error]:', err));
        },
        passThroughOnException() {}
      } as any;

      // Profile selection:
      //  - SNI <profileKey>.<domain>   -> that profile (logged per its own settings)
      //  - SNI <domain> (no key)       -> default profile (SERVERFULL_DEFAULT_PROFILE_KEY), never logged
      //  - SNI key that does not exist -> default profile, never logged (scanners / typos)
      let profile = sniKey ? await resolveProfileByKey(sniKey, env, ctx) : null;
      let noLog = false;
      if (!profile) {
        profile = await resolveDefaultProfile(env, ctx);
        if (!profile || profile.id === 'default') {
          noLog = true;
        }
      }
      if (!profile) {
        // Drop connection if fallback is impossible
        socket.destroy();
        return;
      }

      const context: Context = {
        profileId: profile.id,
        accessPointId: profile.access_point_id,
        accessPointName: profile.access_point_name,
        startTime: Date.now(),
        env,
        ctx,
        noLog
      };

      const host = remoteIp.includes(':') ? `[${remoteIp}]` : remoteIp;
      const request = new Request(`http://${host}/dns-query`, {
        headers: {
          'CF-Connecting-IP': remoteIp,
          'Accept': 'application/dns-message',
          'Content-Type': 'application/dns-message'
        }
      });

      const result = await pipeline.process(request, query, context);
      void recordActiveConnection(env, remoteIp, profile.id, query.name, 'dot');
      void touchProfileAndUserActivity(env, profile.id);
      // Always reply: without an answer the client would wait until its own timeout.
      const answer = result?.answer;
      this.sendMessage(socket, answer && answer.length >= 12 ? answer : createServFail(query.raw));
    } catch (err) {
      console.error('[DoT] Query processing exception:', err);
      let answer: Uint8Array | null = null;
      try {
        const failOpenUpstream = this.options.env.FAIL_OPEN_UPSTREAM || DEFAULT_FAIL_OPEN_UPSTREAM;
        const endpoint = resolveUpstreamEndpoint(failOpenUpstream);
        answer = (await fetchFromUpstream(endpoint, rawMsg)).answer;
      } catch (fallbackErr) {
        console.error('[DoT] Fail-open upstream fallback failed:', fallbackErr);
      }
      this.sendMessage(socket, answer && answer.length >= 12 ? answer : createServFail(rawMsg));
    }
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      if (this.server && this.isRunning) {
        // close() only stops listening, then waits for every connection to end. DoT clients keep theirs open,
        // so close them here and cut whatever is left after a short grace period.
        const force = setTimeout(() => {
          for (const socket of this.tlsSockets) socket.destroy();
          for (const socket of this.rawSockets) socket.destroy();
        }, DOT_STOP_GRACE_MS);
        this.server.close(() => {
          clearTimeout(force);
          this.isRunning = false;
          console.log('[DoT] Service stopped.');
          resolve();
        });
        for (const socket of this.tlsSockets) socket.end();
      } else {
        resolve();
      }
    });
  }
}
