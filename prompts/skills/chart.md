Write a fenced `chart` block in a `board_note` when the reader needs to see a pattern, such as a rate
changing over time. Use a table when exact values matter.

`board_note` adds a text audit to its reply: a summary of the chart type and label and dataset counts
when available, plus any warnings. The audit does not render the chart or confirm that it renders.
The board card separately shows a static PNG or an error if it cannot parse or draw the chart. The
PNG has no interactive tooltips or legend controls.

## Fence and config

```chart
{
  "type": "bar",
  "data": {
    "labels": ["09:00", "10:00", "11:00"],
    "datasets": [{ "label": "errors (count)", "data": [12, 9, 3] }]
  }
}
```

Put an LF newline immediately after `chart` in the opening fence, with no trailing spaces or CR.
Close with the same number of backticks. The untrimmed body may have at most 20,000 characters
(measured by JavaScript string length, including whitespace). Use strict JSON: double quotes on keys
and strings, no trailing commas or comments.

## The keys worth knowing

- Supply a `type` and a `data` object. Use one of the bundled types: `bar`, `line`, `pie`, `doughnut`,
  `polarArea`, `radar`, `bubble`, or `scatter`.
- Put one entry per series in `data.datasets`. Use each dataset's `label` for its name and unit in a
  series legend. Pie, doughnut, and polar area legends show categories from `data.labels`; put the
  unit in the caption. For categorical data, supply one value for each label, in order. For scatter
  or bubble charts, use points with `x` and `y` (and `r` for bubbles) in the dataset's `data`;
  separate labels are optional.
- Use dataset options such as `backgroundColor`, `borderColor`, `borderWidth` and `fill` to style a
  series, or set a dataset's `type` to mix chart types. Use `options.indexAxis: "y"` for horizontal
  bars, `options.scales.y.beginAtZero` for a zero baseline on the y-axis, and
  `options.plugins.legend.display` to control the legend.

The board passes the parsed JSON to Chart.js 4.6.1 after filling missing dataset colors and overriding
four options: `responsive`, `maintainAspectRatio` and `animation` are `false`; `devicePixelRatio` is set
by the board for a sharp snapshot. Use built-in Chart.js settings that work with JSON data and a static
draw. JSON cannot carry functions: a quoted callback is just a string, and an unquoted function makes
the body invalid JSON.

## What the board draws without being asked

- Linear and logarithmic scales get compact tick labels by default: `1250000` reads `1.25M` and `1800`
  reads `1.8k`.
- Automatic value labels apply to bar and line marks whose raw values are finite, nonzero numbers.
  Zero, strings and point objects get no label. The chart must have at most two datasets and at most
  twelve entries across their `data` arrays, including entries that get no label. These labels also
  use compact numbers. Set `"options": { "valueLabels": false }` to turn them off.
- The board fills `backgroundColor` and `borderColor` separately when either is missing. For line and
  radar datasets, the default background is a lighter version of the series color.
- Set `options.goal` to a finite number, such as `250`, to draw a dashed rule labelled `goal 250`.
  The board uses the y-axis, or the x-axis when `options.indexAxis` is `"y"`, and skips the rule if the
  scale cannot map the goal to a finite position. Make sure the scale includes the goal; the rule does
  not extend the scale's range.

## The rules

- Aim for ten labels or fewer. Passing `size: "wide"` to `board_note` suppresses the warning about
  more than ten labels. It does not change the chart's 400 × 240 CSS pixel layout. The PNG can shrink
  to fit a narrower card, but it does not stretch to fill a wide one.
- Use `indexAxis: "y"` for bars with long labels. Shorten labels or use a table if they still crowd.
- Keep one chart per card.
- Order categories for the comparison, such as largest to smallest for a ranking. Keep time series
  in chronological order.
- Put the unit in the dataset label, such as `"latency (ms)"`. Share an axis only when the series
  measure comparable quantities in the same unit.
- No chart for a single number. One value is a sentence.

## Examples

### OK — errors per hour, one series

```chart
{
  "type": "bar",
  "data": {
    "labels": ["09:00", "10:00", "11:00", "12:00"],
    "datasets": [{ "label": "errors (count)", "data": [12, 9, 3, 2] }]
  }
}
```

Four points, short labels, one series: the drop reads in one glance and the unit sits in the label.

### OK — the worst endpoints first, named in full

```chart
{
  "type": "bar",
  "data": {
    "labels": ["POST /api/v1/boards/:id/notes", "GET /api/v1/boards/:id/cards", "POST /api/v1/boards/:id/threads"],
    "datasets": [{ "label": "failures (count)", "data": [41, 17, 6], "backgroundColor": "#f85149" }]
  },
  "options": { "indexAxis": "y", "scales": { "x": { "beginAtZero": true } } }
}
```

`indexAxis: "y"` because the labels are paths, and the rows arrive in descending order because the
question is which one is biggest.

### OK — a line over a bar, one card

```chart
{
  "type": "bar",
  "data": {
    "labels": ["09:00", "10:00", "11:00", "12:00"],
    "datasets": [
      { "label": "p50 latency (ms)", "data": [120, 150, 210, 170], "backgroundColor": "#1f6feb" },
      { "type": "line", "label": "p95 latency (ms)", "data": [180, 240, 610, 430], "borderColor": "#f85149", "fill": false }
    ]
  },
  "options": { "scales": { "y": { "beginAtZero": true } } }
}
```

Both series measure latency in milliseconds on the same axis. Compare how far the 95th percentile
rises above the median. Put counts such as retries in a separate chart or a table.

### OK — a goal line over the bars

```chart
{
  "type": "bar",
  "data": {
    "labels": ["2024-11", "2024-12", "2025-01"],
    "datasets": [{ "label": "requests (count)", "data": [74000, 91000, 118000] }]
  },
  "options": { "goal": 100000, "indexAxis": "y" }
}
```

Reach for `goal` when one number is the pass mark and the question is which bars clear it: the rule
and its label are the comparison, and no second series is needed to draw it.

### NOK — a callback the config cannot carry

```chart
{
  "type": "line",
  "data": {
    "labels": ["09:00", "10:00"],
    "datasets": [{ "label": "p95 (ms)", "data": [180, 240] }]
  },
  "options": { "scales": { "y": { "ticks": { "callback": (value) => value + "ms" } } } }
}
```

The function makes the body invalid JSON. `board_note` warns about the parse error, and the card shows
an error in place of the PNG. Keep the unit in the dataset label.

### NOK — twelve series nobody can read

```chart
{
  "type": "line",
  "data": {
    "labels": ["09:00", "10:00"],
    "datasets": [
      { "label": "p25 (ms)", "data": [60, 70] },
      { "label": "p50 (ms)", "data": [90, 110] },
      { "label": "p75 (ms)", "data": [140, 160] },
      { "label": "p90 (ms)", "data": [180, 240] },
      { "label": "p95 (ms)", "data": [220, 300] },
      { "label": "p99 (ms)", "data": [410, 560] },
      { "label": "p999 (ms)", "data": [980, 1400] },
      { "label": "min (ms)", "data": [40, 50] },
      { "label": "max (ms)", "data": [1200, 1600] },
      { "label": "mean (ms)", "data": [110, 150] },
      { "label": "stddev (ms)", "data": [75, 90] },
      { "label": "interquartile range (ms)", "data": [80, 90] }
    ]
  }
}
```

The JSON can be drawn, but twelve lines are hard to distinguish in a 400px chart. Keep the two series
that answer the reader's question, or use a table.
