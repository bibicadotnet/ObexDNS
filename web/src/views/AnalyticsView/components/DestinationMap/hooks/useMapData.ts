import { useState, useEffect, useMemo } from "react";
import type { DestinationItem, CountryMapData } from "../types";
import { getMapTopology } from "../../../../../services";

export function useMapData(destinations: DestinationItem[]) {
  const [geographyData, setGeographyData] = useState<any>(null);

  useEffect(() => {
    getMapTopology()
      .then((data: any) => {
        // Ensure "countries" is the first key in data.objects because react-simple-maps
        // defaults to parsing the first key returned by Object.keys(data.objects).
        if (data && data.objects) {
          const sortedObjects: any = {};
          if (data.objects.countries) {
            sortedObjects.countries = data.objects.countries;
          }
          if (data.objects.land) {
            sortedObjects.land = data.objects.land;
          }
          data.objects = sortedObjects;
        }

        // Ensure all country geometry IDs are 3-digit padded strings (e.g. 4 -> "004")
        // to maintain compatibility with client-side country code mappings.
        if (data && data.objects && data.objects.countries && Array.isArray(data.objects.countries.geometries)) {
          data.objects.countries.geometries.forEach((geom: any) => {
            if (geom.id !== undefined && geom.id !== null) {
              geom.id = String(geom.id).padStart(3, "0");
            }
          });
        }
        setGeographyData(data);
      })
      .catch((e: any) => console.error("Failed to load map topology", e));
  }, []);

  const { destinationMap, anycastCount, totalCountryQueries, totalQueriesCount, rankedDestinations } = useMemo(() => {
    const map: Record<string, CountryMapData> = {};
    let anycast = 0;
    let countrySum = 0;

    destinations.forEach((d) => {
      if (!d.country_code) return;
      const code = d.country_code.toUpperCase();
      const count = Number(d.count) || 0;
      if (count <= 0) return;

      if (code === "ANYCAST") {
        anycast += count;
        return;
      }

      countrySum += count;
      if (map[code]) {
        map[code].count += count;
        if ((!map[code].name || map[code].name === "Unknown") && d.country && d.country !== "Unknown") {
          map[code].name = d.country;
        }
      } else {
        map[code] = {
          count,
          name: d.country,
          countryCode: code,
        };
      }
    });

    const total = countrySum + anycast;
    const ranked = [
      ...(anycast > 0
        ? [{ code: "ANYCAST", name: "Anycast", count: anycast, share: total > 0 ? (anycast / total) * 100 : 0, isAnycast: true }]
        : []),
      ...Object.values(map).map((item) => ({
        code: item.countryCode,
        name: item.name,
        count: item.count,
        share: total > 0 ? (item.count / total) * 100 : 0,
        isAnycast: false,
      })),
    ].sort((a, b) => b.count - a.count);

    return {
      destinationMap: map,
      anycastCount: anycast,
      totalCountryQueries: countrySum,
      totalQueriesCount: total,
      rankedDestinations: ranked,
    };
  }, [destinations]);

  const scaleConfig = useMemo(() => {
    if (totalCountryQueries <= 0) {
      return { maxThreshold: 10, step: 1 };
    }
    if (totalCountryQueries <= 1000) {
      return { maxThreshold: 100, step: 10 };
    }
    const power = Math.floor(Math.log10(totalCountryQueries));
    const maxThreshold = Math.pow(10, power);
    const step = maxThreshold / 10;
    return { maxThreshold, step };
  }, [totalCountryQueries]);

  const getLevel = (count: number) => {
    if (!count || count <= 0) return 0;
    return Math.min(10, Math.floor(count / scaleConfig.step) + 1);
  };

  const formatNumber = (num: number): string => {
    if (num >= 1000000) {
      const v = num / 1000000;
      return Number.isInteger(v) ? `${v}M` : `${v.toFixed(1)}M`;
    }
    if (num >= 1000) {
      const v = num / 1000;
      return Number.isInteger(v) ? `${v}K` : `${v.toFixed(1)}K`;
    }
    return num.toString();
  };

  return {
    geographyData,
    destinationMap,
    anycastCount,
    totalQueriesCount,
    rankedDestinations,
    scaleConfig,
    getLevel,
    formatNumber,
  };
}
