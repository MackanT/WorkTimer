/**
 * One ECharts chart on the Reports page (spec next-ui-build-4 D9; decision
 * 51 d), with the parts every chart there shares: its legend and its empty
 * state, drawn as the mockup's.
 *
 * ECharts comes from `echarts/core` with only the charts and components the
 * page draws, and only the Reports page imports this: vite.config.ts puts
 * ECharts and zrender in chunks of their own, which /next/time never loads.
 * It draws in SVG.
 *
 * The chart fills its card's width and follows it (a ResizeObserver), is
 * disposed when it leaves the page, and takes each new option whole
 * (`notMerge`), so a series no longer there is gone. Its look is the app's
 * dark slate (theme.ts): text, axes, grid lines and the tooltip in the
 * theme's inks, never a series' colour; the series bring their own colours.
 * The legend is HTML above the chart, so it wraps on a phone like the text it
 * sits with. A chart given `onClick` hears a click on a data item (a bar) or
 * on a category's label, and is told its index.
 */
import { makeStyles, tokens } from "@fluentui/react-components";
import { BarChart, CustomChart, LineChart } from "echarts/charts";
import type { BarSeriesOption, CustomSeriesOption, LineSeriesOption } from "echarts/charts";
import { GridComponent, MarkLineComponent, TooltipComponent } from "echarts/components";
import type {
  GridComponentOption,
  MarkLineComponentOption,
  TooltipComponentOption,
} from "echarts/components";
// ECharts' `use` registers parts; renamed, as React's hooks rule would take it for a hook.
import {
  init,
  use as install,
  type ComposeOption,
  type ECElementEvent,
  type ECharts,
} from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { useEffect, useRef } from "react";
import { slate, theme } from "../../theme";
import type { SeriesGroup } from "./series";

install([
  BarChart,
  CustomChart,
  LineChart,
  GridComponent,
  MarkLineComponent,
  TooltipComponent,
  SVGRenderer,
]);

/** What a chart on the page may be given: the charts and components registered above. */
export type ChartOption = ComposeOption<
  | BarSeriesOption
  | CustomSeriesOption
  | LineSeriesOption
  | GridComponentOption
  | MarkLineComponentOption
  | TooltipComponentOption
>;

/** The tooltip's class: Playwright finds it by this. */
export const TOOLTIP_CLASS = "wt-chart-tooltip";

/** A chart's empty state: the breakdown's words (the mockup's). */
export const NO_TIME = "No time in this range.";

/**
 * The charts' look, as an ECharts theme: transparent on the card, labels in
 * slate-400, axis lines slate-600, grid lines slate-700, the tooltip a
 * slate-900 panel with a slate-600 border (never the series' colour, which
 * ECharts would give it by default).
 */
const CHART_THEME = {
  backgroundColor: "transparent",
  textStyle: { color: slate[300], fontFamily: theme.fontFamilyBase, fontSize: 12 },
  categoryAxis: {
    axisLine: { show: true, lineStyle: { color: slate[600] } },
    axisTick: { show: false },
    axisLabel: { color: slate[400], fontSize: 11 },
    splitLine: { show: false },
  },
  valueAxis: {
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: slate[400], fontSize: 11 },
    splitLine: { show: true, lineStyle: { color: slate[700] } },
  },
  tooltip: {
    backgroundColor: slate[900],
    borderColor: slate[600],
    borderWidth: 1,
    padding: [6, 10],
    textStyle: { color: slate[100], fontSize: 12, fontFamily: theme.fontFamilyBase },
    extraCssText: "border-radius: 4px; box-shadow: 0 4px 12px rgba(0, 0, 0, 0.5);",
    axisPointer: { lineStyle: { color: slate[500], width: 1, type: "solid" } },
  },
};

const useStyles = makeStyles({
  chart: { width: "100%", minWidth: 0 },
  legend: {
    display: "flex",
    flexWrap: "wrap",
    gap: "4px 14px",
    margin: "6px 0 10px",
    padding: 0,
    listStyle: "none",
  },
  item: {
    display: "flex",
    alignItems: "center",
    gap: "6px",
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground2,
  },
  swatch: {
    flex: "none",
    width: "10px",
    height: "10px",
    borderRadius: "2px",
  },
  empty: {
    height: "120px",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    color: tokens.colorNeutralForeground3,
  },
});

export interface EChartProps {
  option: ChartOption;
  /** The chart's height in pixels; its width is the card's. */
  height: number;
  /** What it shows, for a screen reader. */
  label: string;
  /** A click on a data item, or on a category's label (an axis with `triggerEvent`): its index. */
  onClick?: (index: number) => void;
}

/** One chart: made when it mounts, given each new option, disposed when it goes. */
export function EChart({ option, height, label, onClick }: EChartProps) {
  const styles = useStyles();
  const element = useRef<HTMLDivElement>(null);
  const chart = useRef<ECharts | null>(null);

  useEffect(() => {
    const node = element.current;
    if (!node) return;
    const made = init(node, CHART_THEME, { renderer: "svg" });
    chart.current = made;
    const observer = new ResizeObserver(() => made.resize());
    observer.observe(node);
    return () => {
      observer.disconnect();
      chart.current = null;
      made.dispose();
    };
  }, []);

  useEffect(() => {
    chart.current?.setOption(option, { notMerge: true });
  }, [option]);

  useEffect(() => {
    const made = chart.current;
    if (!made || !onClick) return;
    const clicked = (params: ECElementEvent) => {
      if (typeof params.dataIndex === "number") onClick(params.dataIndex);
    };
    made.on("click", clicked);
    return () => {
      // Leaving the page disposes the chart first, and its handlers with it.
      if (!made.isDisposed()) made.off("click", clicked);
    };
  }, [onClick]);

  return (
    <div
      ref={element}
      role="img"
      aria-label={label}
      className={styles.chart}
      style={{ height: `${height}px` }}
    />
  );
}

/** The customers in a chart, in their colours, the biggest first (the stack's order). */
export function ChartLegend({ groups }: { groups: SeriesGroup[] }) {
  const styles = useStyles();
  return (
    <ul className={styles.legend} aria-label="Legend">
      {groups.map((group) => (
        <li key={group.key} className={styles.item}>
          <span
            className={styles.swatch}
            style={{ backgroundColor: group.color }}
            aria-hidden="true"
          />
          {group.name}
        </li>
      ))}
    </ul>
  );
}

/** A chart with nothing to draw: by default, no time in the range. */
export function ChartEmpty({ text = NO_TIME }: { text?: string }) {
  const styles = useStyles();
  return <div className={styles.empty}>{text}</div>;
}
