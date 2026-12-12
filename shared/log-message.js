const sensitiveField = /^pass$|password|passphrase|authorization|token|secret|cookie|api[_-]?key|private[_-]?key|session[_-]?id|backup[_-]?codes?|otp|email/i;

export function redactLogText(value) {
  return value
    .replace(/(\b(?:cookies?|session id|authorization)\s*:\s*).+/gi, '$1[redacted]')
    .replace(/("(?:pass|password|apiKey|clientSecret|sessionSecret|sessionId|secretKey|serviceToken|vapidPrivateKey)"\s*:\s*")[^"]*/gi, '$1[redacted]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[redacted]@')
    .replace(/(\b(?:password|secret|token|api[_-]?key|session[_-]?id)\s*[:=]\s*)[^,;\s]+/gi, '$1[redacted]')
    .replace(/(\/(?:shared|invite|reset-password|password-reset|share-links\/validate)\/)[^\s/?#]+/gi, '$1[redacted]')
    .replace(/([?&](?:[^\s=&]*(?:token|password|secret|key)|code|state)=)[^\s&#]+/gi, '$1[redacted]')
    .replace(/\b(Basic|Bearer)\s+[^\s,]+/gi, '$1 [redacted]')
    .replace(/[\r\n\u001b]/g, ' ');
}

function formatValue(arg) {
  try {
    if (typeof arg !== 'object' || arg === null) return redactLogText(String(arg));
    const seen = new WeakSet();
    return JSON.stringify(arg, (key, value) => {
      if (sensitiveField.test(key)) return '[redacted]';
      if (typeof value === 'string') return redactLogText(value);
      if (typeof value === 'bigint') return String(value);
      if (value instanceof Error) return redactLogText(value.name + ': ' + value.message);
      if (value && typeof value === 'object') {
        if (seen.has(value)) return '[circular]';
        seen.add(value);
      }
      return value;
    });
  } catch {
    // A failing toJSON or property getter must never break the error handler.
    return '[unprintable]';
  }
}

export function formatMessage(level, ...args) {
  return '[' + level + '] ' + args.map(formatValue).join(' ');
}
