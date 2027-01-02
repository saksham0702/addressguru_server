// utils/parsePhone.js
// Sorted longest-first so prefixes like "+971" / "+216" / "+1-242" match before "+9" / "+2" / "+1".
const KNOWN_DIAL_CODES = [
  "1242", "1246", "1264", "1268", "1284", "1340", "1345", "1441", "1473",
  "1649", "1664", "1670", "1671", "1684", "1721", "1758", "1767", "1784",
  "1787", "1809", "1829", "1849", "1868", "1869", "1876", "1939",
  "971", "970", "972", "973", "974", "975", "976", "977",
  "960", "961", "962", "963", "964", "965", "966", "967", "968",
  "992", "993", "994", "995", "996", "998",
  "880", "886", "850", "852", "853", "855", "856",
  "670", "672", "673", "674", "675", "676", "677", "678", "679",
  "680", "681", "682", "683", "685", "686", "687", "688", "689", "690", "691", "692",
  "590", "591", "592", "593", "594", "595", "596", "597", "598", "599",
  "500", "501", "502", "503", "504", "505", "506", "507", "508", "509",
  "420", "421", "423",
  "380", "381", "382", "383", "385", "386", "387", "389",
  "370", "371", "372", "373", "374", "375", "376", "377", "378", "379",
  "350", "351", "352", "353", "354", "355", "356", "357", "358", "359",
  "290", "291", "297", "298", "299",
  "260", "261", "262", "263", "264", "265", "266", "267", "268", "269",
  "250", "251", "252", "253", "254", "255", "256", "257", "258",
  "240", "241", "242", "243", "244", "245", "246", "247", "248", "249",
  "230", "231", "232", "233", "234", "235", "236", "237", "238", "239",
  "220", "221", "222", "223", "224", "225", "226", "227", "228", "229",
  "211", "212", "213", "216", "218",
  "98", "95", "94", "93", "92", "91", "90",
  "86", "84", "82", "81",
  "66", "65", "64", "63", "62", "61", "60",
  "58", "57", "56", "55", "54", "53", "52", "51",
  "49", "48", "47", "46", "45", "44", "43", "41", "40",
  "39", "36", "34", "33", "32", "31", "30",
  "27", "20",
  "7", "1",
];

export const normalizeCountryCode = (cc, fallback = "+971") => {
  const digits = String(cc || "").replace(/\D/g, "");
  return digits ? `+${digits}` : fallback;
};

/**
 * Splits a raw phone string and optional explicit countryCode into:
 *   { countryCode: "+91", nationalDigits: "9876543210", fullPhone: "+919876543210" }
 *
 * Ensures countryCode is preserved accurately and is NOT duplicated inside nationalDigits.
 */
export const parsePhoneWithCountryCode = (rawPhone, explicitCountryCode = "") => {
  const phoneStr = String(rawPhone || "").trim();
  const explicitDigits = String(explicitCountryCode || "").replace(/\D/g, "");

  // Case 1: explicit countryCode was provided by the client
  if (explicitDigits) {
    const resolvedCc = `+${explicitDigits}`;
    let digits = phoneStr.replace(/\D/g, "");
    if (phoneStr.startsWith("+") && digits.startsWith(explicitDigits)) {
      digits = digits.slice(explicitDigits.length);
    } else if (phoneStr.startsWith("00") && digits.startsWith(`00${explicitDigits}`)) {
      digits = digits.slice(2 + explicitDigits.length);
    } else if (digits.length > 10 && digits.startsWith(explicitDigits)) {
      digits = digits.slice(explicitDigits.length);
    }
    return {
      countryCode: resolvedCc,
      nationalDigits: digits,
      fullPhone: digits ? `${resolvedCc}${digits}` : "",
    };
  }

  // Case 2: phone starts with "+" or "00" (no separate countryCode passed)
  let digits = phoneStr.replace(/\D/g, "");
  if (phoneStr.startsWith("+") || phoneStr.startsWith("00")) {
    if (phoneStr.startsWith("00")) digits = digits.slice(2);
    const matchedCode = KNOWN_DIAL_CODES.find(
      (code) => digits.startsWith(code) && digits.length > code.length + 5
    );
    if (matchedCode) {
      const national = digits.slice(matchedCode.length);
      return {
        countryCode: `+${matchedCode}`,
        nationalDigits: national,
        fullPhone: `+${matchedCode}${national}`,
      };
    }
  }

  // Case 3: bare local number without prefix
  return {
    countryCode: "+971",
    nationalDigits: digits,
    fullPhone: digits ? `+971${digits}` : "",
  };
};
