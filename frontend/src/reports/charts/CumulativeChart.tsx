/**
 * Cumulative vs target (spec next-ui-build-4 D4 and D9; decision 52 Q15;
 * the mockup): on each day with time, the hours so far as areas stacked by
 * customer, the biggest at the bottom, each semi-transparent under a solid
 * line in its colour; and the target as a dashed pace line, rising on each
 * workday from the range's start, labelled "Target N h" at the right.
 *
 * Without a target (a target of 0 hours, spec next-ui-build-5 D4) there is no
 * pace line: the pace is 0 on every day then. A range whose days with time
 * all come before its first workday has a pace of 0 on each of them too, and
 * draws none either.
 *
 * A legend with two or more customers; one customer selected shows that
 * customer's colour alone. The tooltip of the day under the pointer: each
 * customer's hours so far, "Total so far" and, with a pace line, "Target by
 * then".
 *
 * What it draws comes from series.ts's `cumulative`; this only makes the
 * ECharts option of it.
 */
import { useMemo } from "react";
import { slate } from "../../theme";
import { ChartEmpty, ChartLegend, EChart, TOOLTIP_CLASS, type ChartOption } from "./EChart";
import {
  AXIS_LABELS,
  CHART_GRID,
  FILL_OPACITY,
  hoursLabel,
  labelledAtEnd,
  tickIndices,
  tooltipHtml,
  type CumulativeSeries,
  type TooltipLine,
} from "./series";

/** The chart's height in pixels, Hours over time's. */
const HEIGHT = 224;

/** The pace line: dashed, in the muted ink (the mockup's). */
const PACE_INK = slate[400];

/** Whether the chart has a pace line: a target above 0 by some day shown (D4). */
function hasPace(series: CumulativeSeries): boolean {
  return series.points.some((point) => point.target > 0);
}

/** The ECharts option: an area per customer, stacked, the pace line and the tooltip. */
function cumulativeOption(series: CumulativeSeries, phone: boolean): ChartOption {
  const { groups, points } = series;
  const withPace = hasPace(series);
  const wanted = phone ? AXIS_LABELS.phone : AXIS_LABELS.desktop;
  const ticks = new Set(tickIndices(points.length, wanted));
  // One day alone draws no line: its point shows instead.
  const symbol = points.length === 1 ? "circle" : "none";

  const areas = groups.map((group, i) => ({
    type: "line" as const,
    name: group.name,
    stack: "hours",
    data: points.map((point) => point.hours[i]),
    symbol,
    symbolSize: 6,
    lineStyle: { color: group.color, width: 2 },
    itemStyle: { color: group.color },
    areaStyle: { color: group.color, opacity: FILL_OPACITY },
    emphasis: { disabled: true },
  }));
  const pace = {
    type: "line" as const,
    name: "Target",
    data: labelledAtEnd(
      points.map((point) => point.target),
      series.targetLabel,
    ),
    symbol: "none",
    showAllSymbol: true,
    silent: true,
    z: 5,
    lineStyle: { color: PACE_INK, width: 1.5, type: [6, 4] },
    itemStyle: { color: PACE_INK },
    emphasis: { disabled: true },
    tooltip: { show: false },
  };

  const tooltip = (index: number): string => {
    const point = points[index];
    if (!point) return "";
    const lines: TooltipLine[] = groups.flatMap((group, i) =>
      point.hours[i] > 0
        ? [{ name: group.name, value: hoursLabel(point.hours[i]), color: group.color }]
        : [],
    );
    lines.push({ name: "Total so far", value: hoursLabel(point.total), strong: true });
    if (withPace) lines.push({ name: "Target by then", value: hoursLabel(point.target) });
    return tooltipHtml(point.title, lines);
  };

  return {
    grid: CHART_GRID,
    xAxis: {
      type: "category",
      data: points.map((point) => point.label),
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
    series: withPace ? [...areas, pace] : areas,
  };
}

export interface CumulativeChartProps {
  /** What to draw: series.ts's `cumulative` of the report. */
  series: CumulativeSeries;
  /** Fewer axis labels at a phone's width. */
  phone: boolean;
}

/** Cumulative vs target's legend and chart, or its empty state without time. */
export function CumulativeChart({ series, phone }: CumulativeChartProps) {
  const option = useMemo(() => cumulativeOption(series, phone), [series, phone]);
  if (series.points.length === 0) return <ChartEmpty />;
  return (
    <>
      {series.groups.length > 1 && <ChartLegend groups={series.groups} />}
      <EChart option={option} height={HEIGHT} label={series.subtitle} />
    </>
  );
}
