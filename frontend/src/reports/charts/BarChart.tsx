/**
 * A bar chart of the Reports page (spec next-ui-build-4 D7 and D9; decision
 * 51 k and l; the mockup): Hours by project, Hours by customer and Top work
 * items.
 *
 * - A row per bar, the most hours at the top: its label in a column of its
 *   own at the left (the mockup's fixed width, so the bars of the two cards
 *   side by side start alike), right aligned and cut with "…" past it, then
 *   the bar in its customer's colour, its end rounded, and its hours at the
 *   end.
 * - The tooltip of the row under the pointer, which shades it: the bar's
 *   name, its customer and its hours.
 * - Given `onPick`, a click on a pickable bar or its label picks it (Hours by
 *   customer: show only that customer). Other bars keep the plain pointer.
 * - Without bars, the chart's empty state in its own words.
 *
 * What it draws comes from series.ts (`projectBars`, `customerBars`,
 * `workItemBars`); this only makes the ECharts option of it.
 */
import { makeStyles } from "@fluentui/react-components";
import { useCallback, useMemo } from "react";
import { slate, theme } from "../../theme";
import { ChartEmpty, EChart, TOOLTIP_CLASS, type ChartOption } from "./EChart";
import { barsSummary, hoursLabel, tooltipHtml, type Bar } from "./series";

/** A row per bar, the mockup's 30 px, its bar 14 px thick with its end rounded by RADIUS. */
const ROW = 30;
const THICKNESS = 14;
const RADIUS = 4;

/** The shortest bar in pixels, so a few minutes still show. */
const MIN_LENGTH = 3;

/** Room right of the longest bar for its hours, up to "1,234.5 h". */
const VALUE_ROOM = 64;

/** Between a label and its bar, and between a bar and its hours. */
const LABEL_GAP = 10;
const VALUE_GAP = 8;

const useStyles = makeStyles({
  // The mockup's room between the card's title and its bars.
  bars: { marginTop: "10px" },
});

/** The ECharts option: a horizontal bar per row, its label, its hours and the tooltip. */
function barOption(bars: Bar[], labelWidth: number, clickable: boolean): ChartOption {
  const cursor = (bar: Bar) => (clickable && bar.pickable ? "pointer" : "default");
  return {
    // The labels' column is the grid's left margin, whatever their length:
    // ECharts' outer bounds would fit it to the longest label instead.
    grid: {
      left: labelWidth + LABEL_GAP,
      right: VALUE_ROOM,
      top: 0,
      bottom: 0,
      outerBoundsMode: "none",
    },
    xAxis: { type: "value", show: false, min: 0 },
    yAxis: {
      type: "category",
      inverse: true,
      // The rows by index: two bars may share a label.
      data: bars.map((_, index) => String(index)),
      axisLine: { show: false },
      axisTick: { show: false },
      triggerEvent: clickable,
      axisLabel: {
        // Every row's label, never thinned out.
        interval: 0,
        width: labelWidth,
        overflow: "truncate",
        ellipsis: "…",
        margin: LABEL_GAP,
        color: slate[300],
        fontSize: 13,
        formatter: (value: string) => bars[Number(value)]?.label ?? "",
      },
    },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "shadow", shadowStyle: { color: theme.colorSubtleBackgroundHover } },
      confine: true,
      className: TOOLTIP_CLASS,
      formatter: (params) => {
        const first = Array.isArray(params) ? params[0] : params;
        const bar = bars[first?.dataIndex ?? -1];
        return bar ? tooltipHtml(bar.tooltip.title, bar.tooltip.lines) : "";
      },
    },
    series: [
      {
        type: "bar",
        name: "Hours",
        barWidth: THICKNESS,
        barMinHeight: MIN_LENGTH,
        emphasis: { disabled: true },
        label: {
          show: true,
          position: "right",
          distance: VALUE_GAP,
          color: slate[100],
          fontSize: 12,
          textBorderWidth: 0,
          formatter: (params) => hoursLabel(Number(params.value)),
        },
        data: bars.map((bar) => ({
          value: bar.hours,
          cursor: cursor(bar),
          itemStyle: { color: bar.color, borderRadius: [0, RADIUS, RADIUS, 0] },
        })),
      },
    ],
  };
}

export interface BarChartProps {
  /** What to draw: series.ts's bars of the report, the most hours first. */
  bars: Bar[];
  /** The labels' column in pixels: series.ts's BAR_LABEL_WIDTH or ITEM_LABEL_WIDTH. */
  labelWidth: number;
  /** What the chart says without bars. */
  empty: string;
  /** A click on a pickable bar or its label: that bar. Without it, no bar is clickable. */
  onPick?: (bar: Bar) => void;
}

/** A bar chart, or its empty state without bars. */
export function BarChart({ bars, labelWidth, empty, onPick }: BarChartProps) {
  const styles = useStyles();
  const clickable = onPick !== undefined;
  const option = useMemo(
    () => barOption(bars, labelWidth, clickable),
    [bars, labelWidth, clickable],
  );
  const clicked = useCallback(
    (index: number) => {
      const bar = bars[index];
      if (bar?.pickable) onPick?.(bar);
    },
    [bars, onPick],
  );
  if (bars.length === 0) return <ChartEmpty text={empty} />;
  return (
    <div className={styles.bars}>
      <EChart
        option={option}
        height={bars.length * ROW}
        label={barsSummary(bars)}
        onClick={clickable ? clicked : undefined}
      />
    </div>
  );
}
