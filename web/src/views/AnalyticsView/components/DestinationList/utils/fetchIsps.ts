import { getProfileAnalytics } from "../../../../../services";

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
  let queryParams = `?country_code=${encodeURIComponent(countryCode)}&range=${encodeURIComponent(range)}`;

  if (range === "custom" && customRange.start && customRange.end) {
    const since = Math.floor(new Date(customRange.start).getTime() / 1000);
    const until = Math.floor(new Date(customRange.end).getTime() / 1000);
    queryParams += `&start=${since}&end=${until}`;
  }

  if (accessPointId) {
    queryParams += `&access_point_id=${encodeURIComponent(accessPointId)}`;
  }

  try {
    const serverData: unknown = await getProfileAnalytics(profileId, "isps", queryParams);
    if (Array.isArray(serverData)) {
      return serverData as IspStat[];
    }
  } catch (serverErr) {
    console.debug("[DestinationList] Server ISP fetch failed:", serverErr);
  }

  return [];
}
