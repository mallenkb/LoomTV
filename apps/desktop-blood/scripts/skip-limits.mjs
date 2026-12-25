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

export function acceptsRange(request, range) {
  const { minimum, maximum } = durationLimit(request, range.kind);
  const length = range.until - range.begin;
  return length >= minimum && length <= maximum;
}
