import { Env, User, Profile, ProfileSettings, ExecutionContext } from "../../types";
import { ProfileModel } from "../../models/profile";
import { ListModel } from "../../models/list";
import { LogModel } from "../../models/log";
import { generateId } from "../../lib/auth";
import { isSafeUrl, isSafeUrlWithDnsCheck, isPublicInternetIP } from "../../utils/validator";
import { buildDNSQuery, parseDNSAnswer } from "../../utils/dns";
import { resolveClientGeoCountry, fetchGeoIP } from "../../utils/geoip";
import { buildServerLocationGeoPayload, isServerClientIp, isServerDestination, resolveServerIdentity } from "../../utils/serverIdentity";
import { pipeline } from "../../pipeline";
import { PROFILE_NAME_REGEX } from "../../utils/validator";
import { getDefaultUpstreamUrl, getDefaultProfileFilterUrls, getPresetUpstreams } from "../../constants/presets";
import { syncAllListsForProfile } from "../../utils/sync";
import { validateEcsSettings } from "../../utils/ecsSubnet";
import { probeUpstream } from "../../pipeline/resolver/probe";
import { parseDomainUpstreamLines, getDomainUpstreamLimits, type DomainUpstreamLimitsEnv } from "../../lib/domainUpstreams";
import { AccessPointModel } from "../../models/accessPoint";
import { profileKeyMemoryMap } from "../../pipeline/cache";
import { cacheUtils } from "../../utils/cache";
import { isServerfullEnv } from "../../utils/serverfullEnv";
import { envNumber } from "../../utils/envNumber";

/** Schemes a user may type as upstream: DoH (https://) and DoT (tls:// or dot://, RFC 7858). */
const USER_UPSTREAM_SCHEME = /^(https|tls|dot):\/\//;
const UPSTREAM_FORMAT_ERROR = "Invalid upstream URL format. Only DoH (https://) and DoT (tls://) are supported.";

/**
 * Validates and normalizes the Domain Upstreams lines of a settings update.
 *
 * Syntax errors are reported per line (one per row of the message, at most 8). Every distinct upstream
 * is SSRF-checked, and upstreams that are new (not already used by the stored rules or as the stored
 * main upstream) are probed with a real DNS query before the settings are saved.
 * The limits come from the DOMAIN_UPSTREAMS_MAX_* environment variables (built-in defaults when unset).
 */
export async function validateDomainUpstreamSettings(
  raw: unknown,
  previousSettings: Partial<ProfileSettings>,
  env?: DomainUpstreamLimitsEnv | null
): Promise<{ ok: true; lines: string[] } | { ok: false; error: string }> {
  const fail = (error: string) => ({ ok: false as const, error });
  const limits = getDomainUpstreamLimits(env);

  if (raw === null) raw = [];
  if (!Array.isArray(raw)) return fail("Domain upstreams must be a list of lines.");
  if (raw.length > limits.maxLines) return fail(`Domain upstreams: too many lines (max ${limits.maxLines}).`);

  const lines: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (typeof entry !== 'string') return fail(`Domain upstreams: line ${i + 1} is not text.`);
    const trimmed = entry.trim();
    if (trimmed.length > limits.maxLineLength) {
      return fail(`Domain upstreams: line ${i + 1} is too long (max ${limits.maxLineLength} characters).`);
    }
    lines.push(trimmed);
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  const parsed = parseDomainUpstreamLines(lines);
  if (parsed.errors.length > 0) {
    const shown = parsed.errors.slice(0, 8).map((e) => `Line ${e.line}: ${e.message}`);
    if (parsed.errors.length > shown.length) shown.push(`...and ${parsed.errors.length - shown.length} more.`);
    return fail(shown.join('\n'));
  }
  if (parsed.domainCount > limits.maxDomains) {
    return fail(`Domain upstreams: too many domains (max ${limits.maxDomains}).`);
  }
  if (parsed.upstreams.length > limits.maxUpstreams) {
    return fail(`Domain upstreams: too many different upstreams (max ${limits.maxUpstreams}).`);
  }

  // SSRF guard (private networks, localhost, DNS-resolved private IPs) for every distinct upstream.
  const safety = await Promise.all(parsed.upstreams.map((url) => isSafeUrlWithDnsCheck(url)));
  const unsafe = parsed.upstreams.find((_, i) => !safety[i]);
  if (unsafe) {
    return fail(`Invalid upstream "${unsafe}". Private networks and localhosts are not allowed.`);
  }

  // Probe only what is new: unrelated saves must keep working while an old upstream is temporarily down.
  const alreadyVerified = new Set<string>(parseDomainUpstreamLines(
    Array.isArray(previousSettings.domain_upstreams)
      ? previousSettings.domain_upstreams.filter((l): l is string => typeof l === 'string')
      : []
  ).upstreams);
  if (Array.isArray(previousSettings.upstream) && previousSettings.upstream[0]) {
    alreadyVerified.add(previousSettings.upstream[0]);
  }
  const toProbe = parsed.upstreams.filter((url) => !alreadyVerified.has(url));
  const probes = await Promise.all(toProbe.map(async (url) => ({ url, result: await probeUpstream(url) })));
  for (const { url, result } of probes) {
    if (!result.ok) return fail(`Upstream verification failed for ${url}: ${result.error}`);
  }

  return { ok: true, lines };
}

/**
 * Helper to clamp profile settings to effective user role limits before returning to client.
 */
export function clampProfileSettingsForUser(profile: Profile, user: User | null, env: Env): Profile {
  const globalMax = envNumber(env.MAX_LOG_RETENTION_DAYS, 30);
  const normalUserMax = envNumber(env.NORMAL_USER_MAX_LOG_RETENTION_DAYS, Math.min(7, globalMax), { max: globalMax });
  const adminMax = envNumber(env.ADMIN_USER_MAX_LOG_RETENTION_DAYS, globalMax, { max: globalMax });
  const roleCap = user?.role === 'admin' ? adminMax : normalUserMax;

  try {
    const isString = typeof profile.settings === 'string';
    const settings = isString ? JSON.parse(profile.settings || '{}') : JSON.parse(JSON.stringify(profile.settings || {}));
    if (settings.log_retention_days != null) {
      const parsed = Number(settings.log_retention_days);
      if (Number.isFinite(parsed) && parsed > roleCap) {
        settings.log_retention_days = roleCap;
        return {
          ...profile,
          settings: isString ? JSON.stringify(settings) : settings
        };
      }
    }
  } catch {}
  return profile;
}

/**
 * Handle requests to /api/profiles (without specific profile ID)
 */
export async function handleProfilesCoreCollectionRequest(
  request: Request,
  env: Env,
  user: User,
  pathParts: string[],
  ctx?: ExecutionContext
): Promise<Response> {
  const profileModel = new ProfileModel(env.DB, env);

  // GET /api/profiles
  if (request.method === 'GET') {
    const results = await profileModel.listByOwner(user.id);
    const clamped = results.map(p => clampProfileSettingsForUser(p, user, env));
    
    // Determine which profile is default
    let defaultProfileId: string | null = null;
    for (const p of clamped) {
      try {
        const s = typeof p.settings === 'string' ? JSON.parse(p.settings || '{}') : p.settings;
        if (s?.is_default === true) {
          defaultProfileId = p.id;
          break;
        }
      } catch {}
    }
    // If no profile explicitly marked as default, the earliest created profile (oldest) is the default
    if (!defaultProfileId && clamped.length > 0) {
      const sortedByCreated = [...clamped].sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
      defaultProfileId = sortedByCreated[0].id;
    }

    const enriched = clamped.map(p => ({
      ...p,
      is_default: p.id === defaultProfileId
    }));
    return new Response(JSON.stringify(enriched), {
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Pragma': 'no-cache',
        'Expires': '0'
      }
    });
  }

  // POST /api/profiles
  if (request.method === 'POST') {
    const body = await request.json() as { name?: unknown; is_default?: boolean; apply_default_filters?: boolean };
    const trimmedName = typeof body?.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
    
    if (!trimmedName || !PROFILE_NAME_REGEX.test(trimmedName)) {
      return new Response("Invalid Profile Name format", { status: 400 });
    }

    const existingProfiles = await profileModel.listByOwner(user.id);
    const maxProfiles = Number(env.MAX_PROFILES_PER_USER) || 10;
    if (existingProfiles.length >= maxProfiles) return new Response(`Profile limit exceeded (max ${maxProfiles})`, { status: 400 });

    const existing = existingProfiles.find(p => p.name === trimmedName);
    if (existing) return new Response("The profile name already exists", { status: 400 });

    const newId = generateId(6);
    const globalMaxRetention = env.MAX_LOG_RETENTION_DAYS !== undefined && env.MAX_LOG_RETENTION_DAYS !== ''
      ? Number(env.MAX_LOG_RETENTION_DAYS)
      : 30;
    const adminDefaultRetention = env.DEFAULT_LOG_RETENTION_DAYS !== undefined && env.DEFAULT_LOG_RETENTION_DAYS !== ''
      ? Math.min(Number(env.DEFAULT_LOG_RETENTION_DAYS), globalMaxRetention)
      : Math.min(7, globalMaxRetention);
    const normalUserMaxRetention = env.NORMAL_USER_MAX_LOG_RETENTION_DAYS !== undefined && env.NORMAL_USER_MAX_LOG_RETENTION_DAYS !== ''
      ? Math.min(Number(env.NORMAL_USER_MAX_LOG_RETENTION_DAYS), globalMaxRetention)
      : Math.min(7, globalMaxRetention);
    const normalUserDefaultRetention = env.NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS !== undefined && env.NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS !== ''
      ? Math.min(Number(env.NORMAL_USER_DEFAULT_LOG_RETENTION_DAYS), normalUserMaxRetention)
      : Math.min(1, normalUserMaxRetention);

    const defaultRetentionDays = user?.role === 'admin' ? adminDefaultRetention : normalUserDefaultRetention;
    const defaultUpstream = getDefaultUpstreamUrl(env);

    // If user specified is_default: true, clear is_default from existing profiles
    if (body.is_default === true && existingProfiles.length > 0) {
      for (const p of existingProfiles) {
        let s: ProfileSettings = typeof p.settings === 'string' ? JSON.parse(p.settings || '{}') : JSON.parse(JSON.stringify(p.settings || {}));
        if (s.is_default) {
          s.is_default = false;
          await profileModel.updateSettings(p.id, s);
          ctx?.waitUntil(pipeline.clearCache(p.id, true, env));
        }
      }
    } else {
      // If existing profiles exist but none is marked default, mark the earliest existing profile as default
      const hasDefaultProfile = existingProfiles.some(p => {
        try {
          const s = typeof p.settings === 'string' ? JSON.parse(p.settings || '{}') : p.settings;
          return s?.is_default === true;
        } catch { return false; }
      });
      if (existingProfiles.length > 0 && !hasDefaultProfile) {
        const sorted = [...existingProfiles].sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
        const earliest = sorted[0];
        try {
          let s = typeof earliest.settings === 'string' ? JSON.parse(earliest.settings || '{}') : JSON.parse(JSON.stringify(earliest.settings || {}));
          s.is_default = true;
          await profileModel.updateSettings(earliest.id, s);
        } catch {}
      }
    }

    const isDefaultSetting = existingProfiles.length === 0 ? true : Boolean(body.is_default);

    const defaultSettings: ProfileSettings = {
      upstream: [defaultUpstream],
      ecs: { enabled: true, use_client_ip: true },
      log_retention_days: defaultRetentionDays,
      skip_log_on_pass: false,
      default_policy: 'ALLOW',
      best_effort_ech: { enabled: false },
      is_default: isDefaultSetting
    };
    await profileModel.create({ id: newId, owner_id: user.id, name: trimmedName || "Unnamed Profile", settings: defaultSettings });

    // Attach default filter lists to the profile if configured
    const applyDefaultFilters = body.apply_default_filters !== false;
    let listsAttached = false;
    if (applyDefaultFilters) {
      try {
        const defaultFilterUrls = getDefaultProfileFilterUrls(env);
        if (defaultFilterUrls.length > 0) {
          const listModel = new ListModel(env.DB);
          await listModel.addListsBulk(newId, defaultFilterUrls);
          listsAttached = true;
        }
      } catch (listErr) {
        console.warn(`[Profiles] Failed to attach default filter lists to profile ${newId}:`, listErr);
      }
    }

    if (listsAttached && ctx) {
      ctx.waitUntil(
        syncAllListsForProfile(newId, env, ctx).catch((err) => {
          console.error(`[Profiles] Background sync failed for profile ${newId}:`, err);
        })
      );
    }

    return new Response(JSON.stringify({ id: newId }), { status: 201 });
  }

  return new Response("Method Not Allowed", { status: 405 });
}

/**
 * Handle core requests to /api/profiles/:id
 */
export async function handleProfilesCoreRequest(
  request: Request,
  env: Env,
  user: User | null,
  profile: Profile,
  pathParts: string[],
  ctx: ExecutionContext
): Promise<Response> {
  const profileModel = new ProfileModel(env.DB, env);
  const logModel = new LogModel(env.DB, env);
  const profileId = profile.id;

  // Handles:
  // - DELETE /api/profiles/:id
  // - PATCH /api/profiles/:id (updateName)
  // - GET /api/profiles/:id
  if (pathParts.length === 3) {
    if (request.method === 'DELETE') {
      const url = new URL(request.url);
      const newDefaultId = url.searchParams.get('new_default_id');

      let wasDefault = false;
      try {
        const s = typeof profile.settings === 'string' ? JSON.parse(profile.settings || '{}') : profile.settings;
        wasDefault = s?.is_default === true;
      } catch {}

      const isServerfull = isServerfullEnv(env);
      const cache = !isServerfull && typeof caches !== "undefined" && caches ? (caches as any).default : null;
      if (profile.profile_key) {
        profileKeyMemoryMap.delete(profile.profile_key);
        if (cache) {
          ctx.waitUntil(cacheUtils.delete(cache, `doh_key_v1:${profile.profile_key}`));
        }
      }
      try {
        const apModel = new AccessPointModel(env.DB);
        const aps = await apModel.getAccessPoints(profileId);
        for (const ap of aps) {
          if (ap.token) {
            profileKeyMemoryMap.delete(ap.token);
            if (cache) {
              ctx.waitUntil(cacheUtils.delete(cache, `doh_key_v1:${ap.token}`));
            }
          }
        }
      } catch {}
      await profileModel.delete(profileId);
      ctx.waitUntil(pipeline.clearCache(profileId, true, env));

      // Handle reassigning default profile if deleted profile was default or newDefaultId is specified
      if (user) {
        if (newDefaultId) {
          const target = await profileModel.getById(newDefaultId);
          if (target && target.owner_id === user.id) {
            let s: ProfileSettings = typeof target.settings === 'string' ? JSON.parse(target.settings || '{}') : JSON.parse(JSON.stringify(target.settings || {}));
            s.is_default = true;
            await profileModel.updateSettings(target.id, s);
            ctx.waitUntil(pipeline.clearCache(target.id, true, env));
          }
        } else if (wasDefault) {
          const remaining = await profileModel.listByOwner(user.id);
          if (remaining.length > 0) {
            const sorted = [...remaining].sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
            const nextDefault = sorted[0];
            let s: ProfileSettings = typeof nextDefault.settings === 'string' ? JSON.parse(nextDefault.settings || '{}') : JSON.parse(JSON.stringify(nextDefault.settings || {}));
            s.is_default = true;
            await profileModel.updateSettings(nextDefault.id, s);
            ctx.waitUntil(pipeline.clearCache(nextDefault.id, true, env));
          }
        }
      }

      return new Response(null, { status: 204 });
    }

    if (request.method === 'PATCH') {
      const body = await request.json() as { name?: unknown; is_default?: boolean };
      if (body.name !== undefined) {
        const trimmedName = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : '';
        if (!trimmedName || !PROFILE_NAME_REGEX.test(trimmedName)) return new Response("Invalid Profile Name format", { status: 400 });
        await profileModel.updateName(profileId, trimmedName);
      }
      if (body.is_default !== undefined && user) {
        const allProfiles = await profileModel.listByOwner(user.id);
        for (const p of allProfiles) {
          let s: ProfileSettings = typeof p.settings === "string" ? JSON.parse(p.settings || "{}") : JSON.parse(JSON.stringify(p.settings || {}));
          const shouldBeDefault = (p.id === profileId && body.is_default === true);
          if (s.is_default !== shouldBeDefault) {
            s.is_default = shouldBeDefault;
            await profileModel.updateSettings(p.id, s);
            ctx.waitUntil(pipeline.clearCache(p.id, true, env));
          }
        }
      }
      ctx.waitUntil(pipeline.clearCache(profileId, true, env));
      return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
    }

    if (request.method === 'GET') {
      const clamped = clampProfileSettingsForUser(profile, user, env);
      let isDefault = false;
      try {
        const s = typeof clamped.settings === 'string' ? JSON.parse(clamped.settings || '{}') : clamped.settings;
        isDefault = s?.is_default === true;
      } catch {}
      if (!isDefault && user) {
        const all = await profileModel.listByOwner(user.id);
        if (all.length === 1 && all[0].id === profileId) {
          isDefault = true;
        } else if (all.length > 0) {
          const hasAnyDefault = all.some(p => {
            try {
              const s = typeof p.settings === 'string' ? JSON.parse(p.settings || '{}') : p.settings;
              return s?.is_default === true;
            } catch { return false; }
          });
          if (!hasAnyDefault) {
            const sorted = [...all].sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
            if (sorted[0].id === profileId) {
              isDefault = true;
            }
          }
        }
      }
      return new Response(JSON.stringify({ ...clamped, is_default: isDefault }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    return new Response("Method Not Allowed", { status: 405 });
  }

  // POST /api/profiles/:id/rotate_key
  if (pathParts[3] === 'rotate_key' && request.method === 'POST') {
    const oldKey = profile.profile_key;
    const newKey = generateId(12);
    await profileModel.rotateKey(profileId, newKey);
    if (oldKey) {
      profileKeyMemoryMap.delete(oldKey);
      const isServerfull = isServerfullEnv(env);
      const cache = !isServerfull && typeof caches !== "undefined" && caches ? (caches as any).default : null;
      if (cache) {
        ctx.waitUntil(cacheUtils.delete(cache, `doh_key_v1:${oldKey}`));
      }
    }
    ctx.waitUntil(pipeline.clearCache(profileId, false, env));
    return new Response(JSON.stringify({ profile_key: newKey }), { headers: { 'Content-Type': 'application/json' } });
  }

  // PATCH /api/profiles/:id/settings
  if (pathParts[3] === 'settings' && request.method === 'PATCH') {
    const newSettings = await request.json() as ProfileSettings;
    
    // Enforce log retention limit
    const globalMaxRetention = envNumber(env.MAX_LOG_RETENTION_DAYS, 30);
    const adminMaxRetention = envNumber(env.ADMIN_USER_MAX_LOG_RETENTION_DAYS, globalMaxRetention, { max: globalMaxRetention });
    const normalUserMax = envNumber(env.NORMAL_USER_MAX_LOG_RETENTION_DAYS, Math.min(7, globalMaxRetention), { max: globalMaxRetention });
    const userMaxRetention = user?.role === 'admin' ? adminMaxRetention : normalUserMax;

    if (newSettings.log_retention_days != null) {
      const parsedDays = Number(newSettings.log_retention_days);
      newSettings.log_retention_days = Number.isFinite(parsedDays)
        ? Math.max(0, Math.min(parsedDays, userMaxRetention))
        : 0;
    }
    
    // Load the stored settings first: upstream is only re-probed when it actually changed.
    const oldProfile = await profileModel.getById(profileId);
    let oldSettingsParsed: Partial<ProfileSettings> = {};
    try {
      oldSettingsParsed = JSON.parse(oldProfile?.settings || "{}");
    } catch {}

    if (newSettings.upstream !== undefined) {
      if (!Array.isArray(newSettings.upstream) || newSettings.upstream.length === 0) {
        return new Response("Upstream is required.", { status: 400 });
      }
      const cleaned: string[] = [];
      for (const entry of newSettings.upstream) {
        const trimmed = typeof entry === 'string' ? entry.trim() : '';
        if (!trimmed || trimmed.length > 2048) {
          return new Response("Upstream cannot be empty.", { status: 400 });
        }
        cleaned.push(trimmed);
      }
      newSettings.upstream = cleaned;
    }

    if (newSettings.upstream && Array.isArray(newSettings.upstream)) {
      const previousUpstreams = Array.isArray(oldSettingsParsed.upstream) ? oldSettingsParsed.upstream : [];
      const presetUrls = new Set(getPresetUpstreams(env).map((p) => p.url));
      for (const url of newSettings.upstream) {
        // Users may enter DoH (https://) or DoT (tls://). Admin-defined PRESET_UPSTREAMS entries (any scheme)
        // and an unchanged legacy value stay allowed so presets and unrelated settings still save.
        if (!USER_UPSTREAM_SCHEME.test(url) && !presetUrls.has(url) && !previousUpstreams.includes(url)) {
          return new Response(UPSTREAM_FORMAT_ERROR, { status: 400 });
        }
        // 统一规范化后做安全检查（防 SSRF，包含 DNS 解析校验）
        const normalized = !url.includes('//') && !url.startsWith('/') ? `tcp://${url}` : url;
        if (!(await isSafeUrlWithDnsCheck(normalized))) {
          return new Response("Invalid upstream URL. Private networks and localhosts are not allowed.", { status: 400 });
        }
      }
    }

    // Verify that a *changed* upstream really resolves before saving it. Saving an upstream that
    // only looks valid (e.g. a DoH host without "/dns-query" -> HTTP 403) would break every query
    // of the profile immediately. Unchanged upstreams are not re-probed so unrelated settings
    // (log retention, policy ...) can still be saved while the upstream is temporarily down.
    if (newSettings.upstream && newSettings.upstream.length > 0) {
      const previousUpstream = Array.isArray(oldSettingsParsed.upstream) ? oldSettingsParsed.upstream[0] : undefined;
      const nextUpstream = newSettings.upstream[0];
      if (nextUpstream !== previousUpstream) {
        const probe = await probeUpstream(nextUpstream);
        if (!probe.ok) {
          return new Response(`Upstream verification failed: ${probe.error}`, { status: 400 });
        }
      }
    }

    // Domain Upstreams (per-domain upstream rules). Omitted = keep the stored rules, so a client that
    // does not know about this field cannot wipe them; send [] to clear.
    if (newSettings.domain_upstreams === undefined) {
      if (Array.isArray(oldSettingsParsed.domain_upstreams) && oldSettingsParsed.domain_upstreams.length > 0) {
        newSettings.domain_upstreams = oldSettingsParsed.domain_upstreams;
      }
    } else if (JSON.stringify(newSettings.domain_upstreams) !== JSON.stringify(oldSettingsParsed.domain_upstreams)) {
      // Unchanged rules (every other settings card re-sends them) skip the SSRF DNS lookups and probes.
      const checked = await validateDomainUpstreamSettings(newSettings.domain_upstreams, oldSettingsParsed, env);
      if (!checked.ok) {
        return new Response(checked.error, { status: 400 });
      }
      newSettings.domain_upstreams = checked.lines;
    }

    // EDNS Client Subnet: reject malformed / empty custom subnets, append default prefix to bare IPs.
    if (newSettings.ecs !== undefined) {
      const ecsResult = validateEcsSettings(newSettings.ecs as any);
      if (!ecsResult.ok) {
        return new Response(ecsResult.error, { status: 400 });
      }
      newSettings.ecs = ecsResult.value;
    }

    // Best-effort ECH: the outer SNI (fronting domain) is server-managed. Only the on/off flag is user-controlled.
    if (newSettings.best_effort_ech !== undefined) {
      const rawEch: unknown = newSettings.best_effort_ech;
      const echEnabled = typeof rawEch === 'boolean' ? rawEch : Boolean((rawEch as { enabled?: unknown } | null)?.enabled);
      newSettings.best_effort_ech = { enabled: echEnabled };
    }

    // 检查旧配置中的 log_retention_days
    let oldDays = 30;
    if (oldSettingsParsed?.log_retention_days != null) {
      oldDays = Number(oldSettingsParsed.log_retention_days);
    }

    await profileModel.updateSettings(profileId, newSettings);

    // 仅在显式缩短日志留存期时触发主动清理，避免每次保存设置无谓执行 DELETE
    const newDays = newSettings.log_retention_days;
    if (newDays != null && Number(newDays) < oldDays) {
      if (Number(newDays) === 0) {
        // 关闭日志时彻底清空当前配置的历史日志 (thực hiện theo chunk có pacing để không nghẽn DNS)
        ctx.waitUntil((async () => {
          try {
            await logModel.deleteByProfile(profileId);
          } catch (e: any) {
            console.error("[Profile] Failed to purge logs on retention disable:", e?.message || e);
          }
        })());
      } else {
        const threshold = Math.floor(Date.now() / 1000 - (Number(newDays) * 24 * 3600));
        ctx.waitUntil(logModel.deleteLogsChunked(profileId, threshold));
      }
    }

    // 设置变更仅清除配置缓存，保留 2.5MB 布隆过滤器缓存
    ctx.waitUntil(pipeline.clearCache(profileId, false, env));
    return new Response(JSON.stringify({ success: true }), { headers: { 'Content-Type': 'application/json' } });
  }

  // POST /api/profiles/:id/probe_upstream
  if (pathParts[3] === 'probe_upstream' && request.method === 'POST') {
    const body = await request.json() as { upstream?: string };
    const upstream = typeof body?.upstream === 'string' ? body.upstream.trim() : '';
    if (!upstream) {
      return new Response("Upstream is required.", { status: 400 });
    }
    if (!USER_UPSTREAM_SCHEME.test(upstream) && !getPresetUpstreams(env).some((p) => p.url === upstream)) {
      return new Response(UPSTREAM_FORMAT_ERROR, { status: 400 });
    }
    const normalized = !upstream.includes('//') && !upstream.startsWith('/') ? `tcp://${upstream}` : upstream;
    if (!(await isSafeUrlWithDnsCheck(normalized))) {
      return new Response("Invalid upstream URL. Private networks and localhosts are not allowed.", { status: 400 });
    }

    const probe = await probeUpstream(upstream);
    if (!probe.ok) {
      return new Response(`Upstream verification failed: ${probe.error}`, { status: 400 });
    }
    return new Response(JSON.stringify({ ok: true, latency: probe.latency }), {
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // POST /api/profiles/:id/test
  if (pathParts[3] === 'test' && request.method === 'POST') {
    const { domain, type } = await request.json() as { domain: string, type: string };
    const rawQuery = buildDNSQuery(domain, type);
    const result = await pipeline.process(request, { name: domain, type, raw: rawQuery }, { profileId, startTime: Date.now(), env, ctx });
    const clientIp = request.headers.get("CF-Connecting-IP") || "127.0.0.1";

    const requestCache = typeof caches !== 'undefined' ? (caches as any).default : null;
    const serverIdentity = env.SERVERFULL_LOCATION?.trim()
      ? await resolveServerIdentity(env, new URL(request.url).hostname, requestCache).catch(() => null)
      : null;

    const rawAnswers = result.answer.length > 0 ? parseDNSAnswer(result.answer) : [];

    // Local geoip for every A/AAAA answer IP (same source as `dest_geoip` in Log Details).
    const uniqueIps = [...new Set(
      rawAnswers.filter((a) => (a.type === "A" || a.type === "AAAA") && isPublicInternetIP(a.data)).map((a) => a.data)
    )].slice(0, 16);
    const geoByIp = new Map<string, unknown>();
    await Promise.all(uniqueIps.map(async (ip) => {
      if (serverIdentity && isServerDestination(domain, ip, serverIdentity)) {
        geoByIp.set(ip, buildServerLocationGeoPayload(serverIdentity.location));
        return;
      }
      const g = await fetchGeoIP(ip).catch(() => null);
      if (g) geoByIp.set(ip, g);
    }));

    const answers = rawAnswers.map((a) => {
      const geo = geoByIp.get(a.data);
      if (!geo) return a;
      const masked = serverIdentity && isServerDestination(domain, a.data, serverIdentity);
      return { ...a, data: masked ? serverIdentity!.location.label : a.data, geo };
    });

    const clientCountry = await resolveClientGeoCountry(request, clientIp);
    const payload = {
      action: result.action,
      reason: result.reason,
      answers,
      diagnostics: result.diagnostics,
      latency: result.latency,
      timings: result.timings,
      client_ip: serverIdentity && isServerClientIp(clientIp, serverIdentity) ? serverIdentity.location.label : clientIp,
      geo_country: serverIdentity && isServerClientIp(clientIp, serverIdentity)
        ? (serverIdentity.location.countryCode || "UNKNOWN")
        : clientCountry,
      success: true
    };

    return new Response(JSON.stringify(payload), { headers: { 'Content-Type': 'application/json' } });
  }

  return new Response("Not Found", { status: 404 });
}
