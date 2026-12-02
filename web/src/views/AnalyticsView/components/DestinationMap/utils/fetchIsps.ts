import { getProfileAnalytics } from "../../../../../services";
import { localDb } from "../../../../../services/localDb";

export interface IspStat {
  name: string;
  count: number;
}

export async function fetchDestinationIsps(params: {
  countryCode: string;
  profileId: string;
  range: string;
  customRange: { start: string; end: string };
  accessPointId?: string;
}): Promise<IspStat[]> {
  const { countryCode, profileId, range, customRange, accessPointId } = params;
  const nowTs = Math.floor(Date.now() / 1000);
  let since: number;
  let until = nowTs;
  let queryParams = `?country_code=${encodeURIComponent(countryCode)}&range=${encodeURIComponent(range)}`;

  if (range === "custom" && customRange.start && customRange.end) {
    since = Math.floor(new Date(customRange.start).getTime() / 1000);
    until = Math.floor(new Date(customRange.end).getTime() / 1000);
    queryParams += `&start=${since}&end=${until}`;
  } else {
    switch (range) {
      case "10m": since = nowTs - 600; break;
      case "1h": since = nowTs - 3600; break;
      case "24h": since = nowTs - 86400; break;
      case "7d": since = nowTs - 604800; break;
      case "30d": since = nowTs - 2592000; break;
      default: since = nowTs - 3600; break;
    }
  }

  if (accessPointId) {
    queryParams += `&access_point_id=${encodeURIComponent(accessPointId)}`;
  }

  try {
    const serverData: unknown = await getProfileAnalytics(profileId, "isps", queryParams);
    if (Array.isArray(serverData) && serverData.length > 0) {
      return serverData as IspStat[];
    }
  } catch (serverErr) {
    console.debug("[DestinationMap] Server ISP fetch failed, trying local DB fallback:", serverErr);
  }

  try {
    const localIsps = await localDb.queryISPs({
      profileId,
      countryCode,
      since,
      until,
      accessPointId: accessPointId || undefined,
    });
    if (localIsps && localIsps.length > 0) {
      return localIsps;
    }
  } catch (err) {
    console.warn("[DestinationMap] Local SQLite ISP query failed:", err);
  }

  return [];
}
