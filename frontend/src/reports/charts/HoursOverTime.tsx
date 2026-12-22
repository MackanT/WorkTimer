/**
 * Hours over time (spec next-ui-build-4 D5 and D9; decision 52; the
 * mockup): the range's columns, per day, ISO week or month by its span,
 * split by customer.
 *
 * - Each column stacks its customers, the biggest at the bottom: a
 *   semi-transparent segment with a solid top edge in the customer's colour,
 *   2 px apart. ECharts' stacked bars cannot draw a top edge alone, so the
 *   columns are a custom series that draws each segment itself.
 * - The dashed average, labelled at the right: the 7-day average with day
 *   columns, one flat line at the average whole week or month with week and
 *   month columns (none with fewer than two columns or no whole one).
 * - A legend with two or more customers; one customer selected shows that
 *   customer's colour alone.
 * - The tooltip of the column under the pointer: its day or span, each
 *   customer's hours, the total and the average.
 * - Past 62 columns (a custom range of more than about five years) one area
 *   in one colour, the selected customer's or amber.
 * - Without time in the range, by day, week or month alike, the empty state
 *   "No time in this range.", as Cumulative vs target shows it: no empty
 *   columns and no average of 0 h (series.ts gives no columns then).
 *
 * What it draws comes from series.ts's `overTime`; this only makes the
 * ECharts option of it.
 */
import { useMemo } from "react";
import { slate } from "../../theme";
import { ChartEmpty, ChartLegend, EChart, TOOLTIP_CLASS, type ChartOption } from "./EChart";
import {
  averageAt,
  AXIS_LABELS,
  CHART_GRID,
  FILL_OPACITY,
  hoursLabel,
  labelledAtEnd,
  LINE_LABEL,
  tickIndices,
  tooltipHtml,
  type Column,
  type OverTimeSeries,
  type SeriesGroup,
  type TooltipLine,
} from "./series";

type Series = NonNullable<ChartOption["series"]>;
type SeriesList = Extract<Series, unknown[]>;
type CustomSeries = Extract<Exclude<Series, unknown[]>, { type?: "custom" }>;
type RenderItem = NonNullable<CustomSeries["renderItem"]>;
type RenderApi = Parameters<RenderItem>[1];
type RenderReturn = ReturnType<RenderItem>;
type Children = NonNullable<Extract<RenderReturn, { type: "group" }>["children"]>;

/** The chart's height in pixels: the mockup's 200 px of columns and the labels under them. */
const HEIGHT = 224;

/** A segment's solid top edge, and the gap above a segment with another on it, in pixels. */
const EDGE = 2;
const GAP = 2;
/** A column is this share of its slot, at most BAR_MAX pixels wide; its top corners round by RADIUS. */
const BAR_SHARE = 0.64;
const BAR_MAX = 30;
const RADIUS = 4;

/** The averages' dashed line, over a halo in the card's colour so it reads across the columns. */
const AVERAGE_INK = slate[300];
const DASHED = { color: AVERAGE_INK, width: 1.5, type: [6, 4] };
const HALO = { color: slate[800], width: 4, opacity: 0.85, type: "solid" as const };

/**
 * One column's segments, from the bottom: each a see-through rectangle with
 * a solid top edge, a gap above every segment but the top one, whose corners
 * are rounded.
 */
function renderColumn(column: Column | undefined, groups: SeriesGroup[], api: RenderApi) {
  if (!column) return null;
  const x = Number(api.value(0));
  const slot = api.size ? (api.size([1, 0]) as number[])[0] : 0;
  const width = Math.max(1, Math.min(BAR_MAX, slot * BAR_SHARE));
  const left = api.coord([x, 0])[0] - width / 2;
  const shown = column.hours.flatMap((hours, i) =>
    hours > 0 ? [{ hours, group: groups[i] }] : [],
  );
  const children: Children = [];
  let below = 0;
  shown.forEach(({ hours, group }, j) => {
    const top = j === shown.length - 1;
    const bottom = api.coord([x, below])[1];
    below += hours;
    const upper = api.coord([x, below])[1];
    const y = top ? upper : Math.min(upper + GAP, bottom);
    const height = Math.max(0, bottom - y);
    children.push(
      {
        type: "rect",
        shape: { x: left, y, width, height, r: top ? [RADIUS, RADIUS, 0, 0] : 0 },
        style: { fill: group.color, opacity: FILL_OPACITY },
      },
      {
        type: "rect",
        shape: {
          x: left,
          y,
          width,
          height: Math.min(EDGE, height),
          r: top ? [EDGE, EDGE, 0, 0] : 0,
        },
        style: { fill: group.color },
      },
    );
  });
  return { type: "group" as const, children, emphasisDisabled: true };
}

/** The 7-day average: a dashed line over its halo, labelled at the right. */
function rollingAverage(series: OverTimeSeries): SeriesList {
  const { average, averageLabel } = series;
  if (average?.kind !== "rolling" || !averageLabel) return [];
  const common = {
    type: "line" as const,
    symbol: "none",
    showAllSymbol: true,
    silent: true,
    emphasis: { disabled: true },
    tooltip: { show: false },
  };
  return [
    { ...common, name: "Average halo", z: 4, data: average.values, lineStyle: HALO },
    {
      ...common,
      name: series.averageName,
      z: 5,
      data: labelledAtEnd(average.values, averageLabel),
      lineStyle: DASHED,
      itemStyle: { color: AVERAGE_INK },
    },
  ];
}

/** The average whole week or month: a dashed line across the chart over its halo, labelled at the right. */
function flatAverage(series: OverTimeSeries) {
  const { average, averageLabel } = series;
  if (average?.kind !== "flat" || !averageLabel) return undefined;
  return {
    silent: true,
    symbol: "none",
    animation: false,
    data: [
      { yAxis: average.value, lineStyle: HALO, label: { show: false } },
      {
        yAxis: average.value,
        lineStyle: DASHED,
        label: { position: "insideEndTop" as const, formatter: () => averageLabel, ...LINE_LABEL },
      },
    ],
  };
}

/** The ECharts option: the columns (or the one area), the average and the tooltip. */
function overTimeOption(series: OverTimeSeries, color: string, phone: boolean): ChartOption {
  const { columns, groups, stacked, average } = series;
  const wanted = phone ? AXIS_LABELS.phone : AXIS_LABELS.desktop;
  const ticks = new Set(tickIndices(columns.length, wanted));
  const drawn = stacked
    ? {
        type: "custom" as const,
        name: "Hours",
        data: columns.map((column, i) => [i, column.total]),
        encode: { x: 0, y: 1 },
        renderItem: ((params, api) =>
          renderColumn(columns[params.dataIndex], groups, api)) satisfies RenderItem,
        markLine: flatAverage(series),
      }
    : {
        type: "line" as const,
        name: "Hours",
        data: columns.map((column) => column.total),
        symbol: "none",
        lineStyle: { color, width: 2 },
        itemStyle: { color },
        areaStyle: { color, opacity: FILL_OPACITY },
        emphasis: { disabled: true },
        markLine: flatAverage(series),
      };

  const tooltip = (index: number): string => {
    const column = columns[index];
    if (!column) return "";
    const lines: TooltipLine[] = stacked
      ? groups.flatMap((group, i) =>
          column.hours[i] > 0
            ? [{ name: group.name, value: hoursLabel(column.hours[i]), color: group.color }]
            : [],
        )
      : [];
    lines.push(
      stacked
        ? { name: "Total", value: hoursLabel(column.total), strong: true }
        : { name: "Hours", value: hoursLabel(column.total), color, strong: true },
    );
    const mean = averageAt(average, index);
    if (mean !== null) lines.push({ name: series.averageName, value: hoursLabel(mean) });
    return tooltipHtml(column.title, lines);
  };

  return {
    grid: CHART_GRID,
    xAxis: {
      type: "category",
      data: columns.map((column) => column.label),
      axisLabel: { interval: (index: number) => ticks.has(index) },
    },
    yAxis: { type: "value", splitNumber: 4 },
    tooltip: {
      trigger: "axis",
      confine: true,
      className: TOOLTIP_CLASS,
      formatter: (params) => {
        const first = Array.isArray(params) ? params[0] : params;
        return tooltip(first?.dataIndex ?? -1);
      },
    },
    series: [drawn, ...rollingAverage(series)],
  };
}

export interface HoursOverTimeProps {
  /** What to draw: series.ts's `overTime` of the report. */
  series: OverTimeSeries;
  /** The one area's colour past 62 columns: series.ts's `singleColor`. */
  color: string;
  /** Fewer axis labels at a phone's width. */
  phone: boolean;
}

/** Hours over time's legend and chart, or its empty state without time. */
export function HoursOverTime({ series, color, phone }: HoursOverTimeProps) {
  const option = useMemo(() => overTimeOption(series, color, phone), [series, color, phone]);
  if (series.columns.length === 0) return <ChartEmpty />;
  return (
    <>
      {series.stacked && series.groups.length > 1 && <ChartLegend groups={series.groups} />}
      <EChart option={option} height={HEIGHT} label={series.subtitle} />
    </>
  );
}
