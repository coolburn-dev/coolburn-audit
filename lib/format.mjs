const whole = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 0 });
const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
export const size = (value) => Number.isFinite(value) ? (Math.abs(value) >= 1e9 ? compact : whole).format(value) : 'Unavailable';
export const pct = (value, total) => total ? Math.round(100 * value / total) + '%' : 'Unavailable';
export const extraJobsText = (value) => value > 0 && value < 1
  ? 'less than one extra job a week'
  : Math.round(value) + (Math.round(value) === 1 ? ' extra job a week' : ' extra jobs a week');
