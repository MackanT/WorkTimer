/**
 * The Reports page's charts, in the mockup's layout (spec next-ui-build-4 D7
 * and D9): Hours over time and Cumulative vs target across the page, then
 * Hours by project beside Hours by customer (one under the other on a phone),
 * then Top work items.
 *
 * Each chart is a card with its title. Hours over time and Cumulative vs
 * target are drawn with ECharts (charts/), from what charts/series.ts works
 * out of the report, each with its subtitle; the bar charts come with ticket
 * 06, here, without changing the page. They get what they need from the page
 * through this component: the report, the customers selected (none: all; one
 * gives Hours over time's single colour past 62 columns) and `onSelect`,
 * which shows other customers instead (Hours by customer's click, decision
 * 51 (l)).
 */
import { makeStyles, mergeClasses, tokens } from "@fluentui/react-components";
import { useId, useMemo, type ReactNode } from "react";
import type { components } from "../api/schema";
import { usePhoneLayout } from "../shell/nav";
import { CumulativeChart } from "./charts/CumulativeChart";
import { HoursOverTime } from "./charts/HoursOverTime";
import { cumulative, overTime, singleColor } from "./charts/series";

type Report = components["schemas"]["Report"];

const CHART_TITLES = {
  overTime: "Hours over time",
  cumulative: "Cumulative vs target",
  byProject: "Hours by project",
  byCustomer: "Hours by customer",
  workItems: "Top work items",
} as const;

const useStyles = makeStyles({
  charts: {
    display: "flex",
    flexDirection: "column",
    gap: "16px",
  },
  pair: {
    display: "grid",
    gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
    gap: "16px",
    alignItems: "start",
  },
  onePerRow: { gridTemplateColumns: "minmax(0, 1fr)" },
  card: {
    minWidth: 0,
    padding: "12px 14px",
    backgroundColor: tokens.colorNeutralBackground1,
    border: `${tokens.strokeWidthThin} solid ${tokens.colorNeutralStroke2}`,
    borderRadius: tokens.borderRadiusLarge,
  },
  head: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "baseline",
    gap: "4px 12px",
  },
  title: {
    margin: 0,
    fontSize: tokens.fontSizeBase400,
    lineHeight: "22px",
    fontWeight: tokens.fontWeightSemibold,
  },
  subtitle: {
    fontSize: tokens.fontSizeBase200,
    color: tokens.colorNeutralForeground3,
  },
});

export interface ChartCardProps {
  title: string;
  /** A line beside the title, e.g. what a dashed line means. */
  subtitle?: ReactNode;
  /** The chart, its legend or its empty state. */
  children?: ReactNode;
}

/** A chart's card: a section named by its title. */
export function ChartCard({ title, subtitle, children }: ChartCardProps) {
  const styles = useStyles();
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className={styles.card}>
      <div className={styles.head}>
        <h2 id={titleId} className={styles.title}>
          {title}
        </h2>
        {subtitle && <span className={styles.subtitle}>{subtitle}</span>}
      </div>
      {children}
    </section>
  );
}

export interface ChartsSectionProps {
  report: Report;
  /** The customers shown (none: all). */
  selected: number[];
  /** Shows these customers instead (none: all), as the toolbar's choice does. */
  onSelect: (ids: number[]) => void;
}

export function ChartsSection({ report, selected }: ChartsSectionProps) {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const hoursOverTime = useMemo(() => overTime(report), [report]);
  const hoursSoFar = useMemo(() => cumulative(report), [report]);
  return (
    <div className={styles.charts}>
      <ChartCard title={CHART_TITLES.overTime} subtitle={hoursOverTime.subtitle}>
        <HoursOverTime series={hoursOverTime} color={singleColor(report, selected)} phone={phone} />
      </ChartCard>
      <ChartCard title={CHART_TITLES.cumulative} subtitle={hoursSoFar.subtitle}>
        <CumulativeChart series={hoursSoFar} phone={phone} />
      </ChartCard>
      <div className={mergeClasses(styles.pair, phone && styles.onePerRow)}>
        <ChartCard title={CHART_TITLES.byProject} />
        <ChartCard title={CHART_TITLES.byCustomer} />
      </div>
      <ChartCard title={CHART_TITLES.workItems} />
    </div>
  );
}
