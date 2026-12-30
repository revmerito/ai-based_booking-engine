/** "IN" → "India". Names and unknown codes stay as they are. */
export const countryName = (country: string): string => {
  if (!/^[A-Z]{2}$/.test(country)) return country;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(country) ?? country;
  } catch {
    return country;
  }
};
