// 민감정보 가드레일 — 고객DB·개인정보·토큰이 방 서버에 남지 않게 막는다.
// 원문은 절대 응답에 싣지 않고, 종류·건수·가린 미리보기만 돌려준다.

function luhnValid(digits) {
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum > 0 && sum % 10 === 0;
}

function mask(value) {
  const v = String(value);
  if (v.length <= 5) return "***";
  return `${v.slice(0, 3)}${"*".repeat(Math.max(3, v.length - 5))}${v.slice(-2)}`;
}

function collect(text, regex, onMatch) {
  const found = new Set();
  const re = new RegExp(regex.source, regex.flags.includes("g") ? regex.flags : regex.flags + "g");
  let m;
  let guard = 0;
  while ((m = re.exec(text)) !== null && guard < 200) {
    guard += 1;
    const hit = onMatch ? onMatch(m[0]) : null;
    if (hit === false) continue;
    found.add(m[0]);
    if (re.lastIndex === m.index) re.lastIndex += 1;
  }
  return [...found];
}

const RULES = [
  {
    type: "rrn",
    label: "주민등록번호",
    severity: "block",
    find: (t) => collect(t, /(?<!\d)\d{6}[-–\s]?[1-8]\d{6}(?!\d)/),
  },
  {
    type: "card",
    label: "카드번호",
    severity: "block",
    find: (t) =>
      collect(t, /(?<!\d)(?:\d{4}[- ]?){3}\d{1,4}(?!\d)|(?<!\d)\d{4}[- ]?\d{6}[- ]?\d{5}(?!\d)/, (raw) => {
        const digits = raw.replace(/\D/g, "");
        return digits.length >= 13 && luhnValid(digits);
      }),
  },
  {
    type: "private_key",
    label: "개인키",
    severity: "block",
    find: (t) => collect(t, /-----BEGIN [A-Z ]*PRIVATE KEY-----/),
  },
  {
    type: "secret",
    label: "API 키·토큰",
    severity: "block",
    find: (t) =>
      collect(
        t,
        /\b(?:sk|pk|rk|sk-proj)-[A-Za-z0-9_-]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{16,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{30,}\b|\bxox[abposr]-[A-Za-z0-9-]{10,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b|\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
      ),
  },
  {
    type: "secret_label",
    label: "비밀번호·키 표기",
    severity: "block",
    find: (t) =>
      collect(
        t,
        /(?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|password|passwd|비밀번호|패스워드|인증키|시크릿)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{8,}/i,
      ),
  },
  {
    type: "phone",
    label: "휴대폰번호",
    severity: "warn",
    find: (t) => collect(t, /(?<!\d)01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}(?!\d)/),
  },
  {
    type: "email",
    label: "이메일",
    severity: "warn",
    find: (t) => collect(t, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/),
  },
  {
    type: "account",
    label: "계좌번호",
    severity: "warn",
    find: (t) =>
      collect(
        t,
        /(?:계좌|계좌번호|입금|송금|통장)\s*(?:번호)?\s*[:：]?\s*\d[\d-]{7,}|\b\d{3,6}-\d{2,6}-\d{4,8}\b/,
      ),
  },
];

/**
 * @param {string} text
 * @param {"block"|"warn"|"off"} mode
 * @returns {{level:"clean"|"warn"|"block", matches:Array}}
 */
export function scan(text, mode = "block") {
  const body = String(text || "");
  if (mode === "off" || !body) return { level: "clean", matches: [] };
  const matches = [];
  for (const rule of RULES) {
    let hits = [];
    try {
      hits = rule.find(body);
    } catch {
      hits = [];
    }
    if (!hits.length) continue;
    const severity = mode === "warn" ? "warn" : rule.severity;
    matches.push({
      type: rule.type,
      label: rule.label,
      severity,
      count: hits.length,
      preview: mask(hits[0]),
    });
  }
  const level = matches.some((m) => m.severity === "block") ? "block" : matches.length ? "warn" : "clean";
  return { level, matches };
}

export function scanParts(parts, mode = "block") {
  const text = parts.filter(Boolean).join("\n");
  return scan(text, mode);
}
