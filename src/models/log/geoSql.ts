/**
 * @file geoSql.ts
 * @description Shared SQLite/D1 SQL expressions for extracting normalized destination country and ISP metadata
 * from `logs` rows (supporting both materialized columns and `dest_geoip` JSON fallback, including Anycast).
 */

const col = (prefix: string, name: string): string => (prefix ? `${prefix}.${name}` : name);

export function destCountryCodeExpr(prefix = ""): string {
  const code = col(prefix, "dest_country_code");
  const json = col(prefix, "dest_geoip");
  return `UPPER(CASE
    WHEN ${code} IS NOT NULL AND ${code} != '' THEN ${code}
    WHEN ${json} IS NOT NULL AND ${json} != '' AND ${json} LIKE '{%' THEN COALESCE(
      NULLIF(json_extract(${json}, '$.country_code'), ''),
      CASE WHEN json_extract(${json}, '$.anycast') = 1 THEN 'ANYCAST' ELSE '' END
    )
    ELSE ''
  END)`;
}

export function destCountryNameExpr(prefix = ""): string {
  const country = col(prefix, "dest_country");
  const json = col(prefix, "dest_geoip");
  return `CASE
    WHEN ${country} IS NOT NULL AND ${country} != '' THEN ${country}
    WHEN ${json} IS NOT NULL AND ${json} != '' AND ${json} LIKE '{%' THEN COALESCE(
      NULLIF(json_extract(${json}, '$.country'), ''),
      CASE WHEN json_extract(${json}, '$.anycast') = 1 THEN 'Anycast' ELSE 'Unknown' END
    )
    ELSE 'Unknown'
  END`;
}

export function hasDestCountryExpr(prefix = ""): string {
  const code = col(prefix, "dest_country_code");
  const json = col(prefix, "dest_geoip");
  return `(
    (${code} IS NOT NULL AND ${code} != '')
    OR (
      ${json} IS NOT NULL AND ${json} != '' AND ${json} LIKE '{%' AND (
        (json_extract(${json}, '$.country_code') IS NOT NULL AND json_extract(${json}, '$.country_code') != '')
        OR json_extract(${json}, '$.anycast') = 1
      )
    )
  )`;
}

export function destIspExpr(prefix = ""): string {
  const isp = col(prefix, "dest_isp");
  const json = col(prefix, "dest_geoip");
  return `CASE
    WHEN ${isp} IS NOT NULL AND ${isp} != '' THEN ${isp}
    WHEN ${json} IS NOT NULL AND ${json} != '' AND ${json} LIKE '{%' THEN json_extract(${json}, '$.isp')
    ELSE NULL
  END`;
}

export function hasDestIspExpr(prefix = ""): string {
  const isp = col(prefix, "dest_isp");
  const json = col(prefix, "dest_geoip");
  return `(
    (${isp} IS NOT NULL AND ${isp} != '')
    OR (${json} IS NOT NULL AND ${json} != '' AND ${json} LIKE '{%' AND json_extract(${json}, '$.isp') IS NOT NULL AND json_extract(${json}, '$.isp') != '')
  )`;
}
