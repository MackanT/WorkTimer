/**
 * Reports at /next/reports (spec next-ui-build-4; decisions 51 and 52; the
 * mockup): the toolbar (the customers, the period and its ‹ › stepping,
 * CSV and Export), the six tiles, the breakdown table and the charts, for
 * one range and choice of customers. GET /api/reports works the range out in
 * the user's zone and counts everything (D1–D3); the page only shows it.
 *
 * It opens on the current month, the customers the user chose last in this
 * browser (useReport.ts, D8). Changing the customers or the period keeps the
 * page as it is while the new report loads, then shows it.
 *
 * Loading, error and empty states as the Time Tracker's: a spinner until the
 * first report, the API's error instead when it fails, and a failed refresh's
 * error above the report, which stays. A signed-out tab shows no report (its
 * banner says why). A range without time shows zeros on the tiles and "No
 * time in this range." in the breakdown.
 *
 * The sort of the breakdown is the page's: CSV downloads the table as it is
 * sorted (csv.ts). The charts are ChartsSection.tsx's, which gets the report,
 * the customers and a way to choose others. While the page shows the report
 * before and loads a new one (`stale`), CSV and Export are disabled: the CSV
 * is always one answer's rows under that answer's name, and Export never
 * opens on the range before.
 *
 * Export opens the Export drawer in the shell's FormHost (D11, ticket 07),
 * through the page's FormOpener, with the range the page shows and its
 * customers: the drawer starts on that month with those customers' projects
 * ticked when the page shows a month, else on last month (ExportForm.tsx).
 */
import {
  makeStyles,
  MessageBar,
  MessageBarBody,
  Spinner,
  tokens,
} from "@fluentui/react-components";
import { useState } from "react";
import { errorMessage } from "../api/client";
import { SignedOutError } from "../api/session";
import { FormOpener } from "../forms/FormHost";
import { Breakdown } from "../reports/Breakdown";
import { ChartsSection } from "../reports/ChartsSection";
import {
  breakdownRows,
  csvFileName,
  csvText,
  DEFAULT_SORT,
  downloadCsv,
  nextSort,
  type BreakdownSort,
} from "../reports/csv";
import { ReportToolbar } from "../reports/ReportToolbar";
import { Tiles } from "../reports/Tiles";
import { offeredCustomers, OPENING, useReport, type Selection } from "../reports/useReport";
import { Icon } from "../shell/icons";
import { usePhoneLayout } from "../shell/nav";
import { AMBER } from "../theme";

const useStyles = makeStyles({
  page: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
    maxWidth: "1400px",
  },
  title: {
    display: "flex",
    alignItems: "center",
    gap: "10px",
  },
  heading: {
    margin: 0,
    fontSize: tokens.fontSizeBase600,
    lineHeight: tokens.lineHeightBase600,
    fontWeight: tokens.fontWeightSemibold,
  },
  icon: { color: AMBER },
  report: {
    display: "flex",
    flexDirection: "column",
    gap: tokens.spacingVerticalL,
  },
});

export function ReportsPage() {
  const styles = useStyles();
  const phone = usePhoneLayout();
  const [selection, setSelection] = useState<Selection>(OPENING);
  const [sort, setSort] = useState<BreakdownSort>(DEFAULT_SORT);
  const { report, pending, stale, error, customers, setCustomers } = useReport(selection);

  const signedOut = error instanceof SignedOutError;
  // A failed load's error; a signed-out tab's banner says it instead.
  const failure =
    error && !signedOut ? (
      <MessageBar intent="error">
        <MessageBarBody>{errorMessage(error)}</MessageBarBody>
      </MessageBar>
    ) : null;

  const body = () => {
    if (pending) return <Spinner label="Loading…" />;
    // Nothing loaded yet, or signed out: the error alone.
    if (report === undefined || signedOut) return failure;
    return (
      // A failed refresh's error above the report, which stays.
      <div className={styles.report} aria-busy={stale || undefined}>
        {failure}
        <Tiles report={report} phone={phone} />
        <Breakdown report={report} sort={sort} onSort={(key) => setSort(nextSort(sort, key))} />
        <ChartsSection report={report} selected={customers} onSelect={setCustomers} />
      </div>
    );
  };

  return (
    <div className={styles.page}>
      <div className={styles.title}>
        <Icon name="reports" size={24} className={styles.icon} />
        <h1 className={styles.heading}>Reports</h1>
      </div>
      <FormOpener>
        {(openForm) => (
          <ReportToolbar
            selection={selection}
            range={report?.range}
            customers={report && offeredCustomers(report)}
            selected={customers}
            onCustomers={setCustomers}
            onSelection={setSelection}
            onCsv={
              report &&
              (() =>
                downloadCsv(csvFileName(report, customers), csvText(breakdownRows(report, sort))))
            }
            onExport={() => openForm({ kind: "export", range: report?.range, customers })}
            loading={stale}
            phone={phone}
          />
        )}
      </FormOpener>
      {body()}
    </div>
  );
}
