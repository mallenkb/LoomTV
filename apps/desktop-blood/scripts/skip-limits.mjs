// Mirror settings.ts normalization. These filter suggestions, never manual ranges.
const defaults = { intro: 180, recap: 120, outro: 300, preview: 120, credits: 300, movie_credits: 900 };

export function durationLimit(request, kind) {
  const key = kind === 'credits' && request.movie ? 'movie_credits' : kind;
  const input = request.limits?.[key];
  const low = Number.isSafeInteger(input?.minimum) ? input.minimum : 15;
  const high = Number.isSafeInteger(input?.maximum) ? input.maximum : defaults[key];
  const minimum = Math.max(1, Math.min(900, low));
  return { minimum, maximum: Math.max(minimum, Math.min(1800, high)) };
}

// Whole seconds remain available for older readers. All interval math uses
// the exact millisecond endpoints, even when one of them is zero.
export function timedRange(kind, begin_ms, until_ms) {
  return { kind, begin: Math.floor(begin_ms / 1000), until: Math.ceil(until_ms / 1000), begin_ms, until_ms };
}

export function durationMs(request) {
  return request.duration_ms || request.duration * 1000;
}

export function openingMs(request) {
  return request.opening_ms || request.opening * 1000;
}

export function beginMs(range) {
  return range.until_ms ? range.begin_ms : range.begin * 1000;
}

export function untilMs(range) {
  return range.until_ms || range.until * 1000;
}

export function acceptsRange(request, range) {
  const { minimum, maximum } = durationLimit(request, range.kind);
  const length = untilMs(range) - beginMs(range);
  return length >= minimum * 1000 && length <= maximum * 1000;
}
