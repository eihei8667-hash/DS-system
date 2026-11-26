const credential = /\b(?:github_pat_[A-Za-z0-9_]{15,}|gh[pousr]_[A-Za-z0-9_]{15,}|sk-[A-Za-z0-9_-]{16,}|AKIA[A-Z0-9]{16}|SESSDATA\s*[=:]|bili_jct\s*[=:]|(?:api[_ -]?key|access[_ -]?token|password)\s*[=:]\s*\S{5,})|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:密码|口令|密钥|令牌)\s*[:：=]\s*\S{5,}/i;
const contact = /[\w.+-]{1,80}@[\w.-]{1,150}\.[A-Za-z]{2,24}\b|(?<![0-9])(?:\+?86[ -]?)?1[3-9][0-9]{9}(?![0-9])|(?<![0-9])(?:\+1[\s.-]?)?(?:\([2-9][0-9]{2}\)|[2-9][0-9]{2}[-. ])[2-9][0-9]{2}[-. ][0-9]{4}(?![0-9])|(?:微信号|群号|\b(?:QQ|UID|OpenID))\s*[:：=]\s*[A-Za-z0-9_-]{4,}/i;
const address = /(?:家庭住址|家庭地址|收件地址|通讯地址|住址|详细地址|门牌号|身份证(?:号码)?|银行卡(?:号)?)\s*(?:是|为|[:：=])\s*\S{2,}|\b(?:home address|mailing address|social security number|credit card number)\s*[:=]\s*\S{2,}/i;

export function classifySensitivity(text, given) {
  if (given !== undefined && !['normal', 'sensitive', 'public'].includes(given)) {
    throw new TypeError('Invalid sensitivity');
  }
  const normalized = text.normalize('NFKC');
  return given === 'sensitive' || credential.test(normalized) || contact.test(normalized) || address.test(normalized)
    ? 'sensitive' : 'normal';
}

export function promptable(value) {
  return value.forgotten !== true && classifySensitivity(value.text, value.sensitivity) === 'normal';
}
