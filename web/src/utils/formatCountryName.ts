export function formatCountryName(countryCode: string, locale: string = "en"): string {
  if (!countryCode) return "";
  const upper = countryCode.toUpperCase().trim();
  if (upper === "ANYCAST") return "Anycast";
  try {
    const regionNames = new Intl.DisplayNames([locale], { type: "region" });
    return regionNames.of(upper) || countryCode;
  } catch (e) {
    return countryCode;
  }
}
