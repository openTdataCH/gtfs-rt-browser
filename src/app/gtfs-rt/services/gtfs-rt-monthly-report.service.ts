import { Injectable } from '@angular/core';
import { APP_URLS } from '../../config';
import type { GtfsRtStaticMonthlyReportDto } from '../dto/monthly-report.dto';

@Injectable({ providedIn: 'root' })
export class GtfsRtMonthlyReportService {
  public loadRecentReports(signal: AbortSignal): void {
    const swissDate = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit'
    }).formatToParts(new Date());
    const year = Number(swissDate.find(part => part.type === 'year')?.value);
    const month = Number(swissDate.find(part => part.type === 'month')?.value);
    const currentMonth = new Date(Date.UTC(year, month - 1, 1));
    const previousMonth = new Date(Date.UTC(year, month - 2, 1));

    void this.loadReport(currentMonth, signal);
    void this.loadReport(previousMonth, signal);
  }

  private async loadReport(date: Date, signal: AbortSignal): Promise<void> {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const reportMonth = `${year}-${month}`;
    const url = `${APP_URLS.gtfsRtStaticMonthlyReports}/${year}/gtfs_rt_static_report-${reportMonth}.json`;

    try {
      const response = await fetch(url, { signal, cache: 'no-cache' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      if (response.status === 204) {
        throw new Error('HTTP 204 No Content');
      }
      const report: GtfsRtStaticMonthlyReportDto | null = await response.json();
      if (report !== null) {
        console.info(`GTFS-RT static monthly report for ${reportMonth}`, report);
      }
    } catch (error) {
      if (!signal.aborted) {
        console.warn(`Could not load GTFS-RT static monthly report for ${reportMonth}`, error);
      }
    }
  }
}
