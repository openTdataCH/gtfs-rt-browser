import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, ElementRef, LOCALE_ID, computed, effect, inject, input, viewChild } from '@angular/core';
import type { GtfsRtStaticMonthlyReportDto } from '../gtfs-rt/dto/monthly-report.dto';

interface ActivityPoint {
  readonly day: string;
  readonly time: string;
  readonly realtime: number | undefined;
  readonly scheduled: number | undefined;
  readonly isNow: boolean;
}

@Component({
  selector: 'app-trip-activity-chart',
  imports: [DatePipe, DecimalPipe],
  templateUrl: './trip-activity-chart.component.html',
  styleUrl: './trip-activity-chart.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class TripActivityChartComponent {
  readonly reports = input.required<ReadonlyMap<string, GtfsRtStaticMonthlyReportDto>>();
  readonly day = input.required<string>();
  readonly time = input.required<string>();
  readonly agencyId = input.required<string>();
  readonly realtime = input<number>();
  readonly scheduled = input<number>();

  private readonly scroller = viewChild<ElementRef<HTMLDivElement>>('activityScroll');
  private readonly numberFormat = new Intl.NumberFormat(inject(LOCALE_ID));

  private readonly history = computed(() => {
    const roundedTime = new Date(`${this.day()}T${this.time()}:00Z`);
    if (roundedTime.getUTCMinutes() === 0) {
      roundedTime.setUTCHours(roundedTime.getUTCHours() - 1);
    }
    roundedTime.setUTCMinutes(0);
    const latestDay = roundedTime.toISOString().slice(0, 10);
    const hour = String(roundedTime.getUTCHours()).padStart(2, '0');
    const snapshotKey = `${hour}00`;
    const reports = this.reports();
    const agencyId = this.agencyId();
    const months = Array.from(reports.keys()).sort();
    let firstDay = latestDay;
    if (months.length > 0) {
      const firstReportDay = `${months[0]}-01`;
      if (firstReportDay < firstDay) {
        firstDay = firstReportDay;
      }
    }

    const points: ActivityPoint[] = [];
    const date = new Date(`${firstDay}T00:00:00Z`);
    for (; date <= roundedTime; date.setUTCDate(date.getUTCDate() + 1)) {
      if ([0, 6].includes(date.getUTCDay())) {
        continue;
      }
      const day = date.toISOString().slice(0, 10);
      const report = reports.get(day.slice(0, 7));
      const dayKey = day.slice(8, 10);
      const snapshot = report?.report_days?.[dayKey]?.[snapshotKey];
      if (snapshot === undefined) {
        if (day !== latestDay) {
          continue;
        }
      }
      const realtimeByAgency = report?.gtfs_rt_active_by_agency?.[dayKey]?.[snapshotKey];
      const staticByAgency = report?.trips_active_by_agency?.[dayKey]?.[snapshotKey];
      let realtime = snapshot?.total_active_rows_no;
      if (agencyId !== '') {
        realtime = countTrips(realtimeByAgency, agencyId);
      } else if (realtime === undefined) {
        realtime = countTrips(realtimeByAgency, agencyId);
      }
      points.push({
        day,
        time: `${hour}:00`,
        realtime,
        scheduled: countTrips(staticByAgency, agencyId),
        isNow: false
      });
    }
    return points;
  });

  protected readonly points = computed(() => {
    const points = this.history().slice();
    points.push({
      day: this.day(), time: this.time(), realtime: this.realtime(), scheduled: this.scheduled(), isNow: true
    });
    return points;
  });

  protected readonly axisMaximum = computed(() => {
    let largest = 0;
    for (const point of this.points()) {
      if (point.realtime !== undefined) {
        largest = Math.max(largest, point.realtime);
      }
      if (point.scheduled !== undefined) {
        largest = Math.max(largest, point.scheduled);
      }
    }
    const half = Math.max(1, largest / 2);
    const unit = 10 ** Math.floor(Math.log10(half));
    const maximum = Math.ceil(half / unit) * unit * 2;
    return maximum;
  });

  constructor() {
    effect(onCleanup => {
      this.history();
      const scroller = this.scroller()?.nativeElement;
      if (scroller === undefined) {
        return;
      }
      const frame = window.requestAnimationFrame(() => {
        scroller.scrollLeft = scroller.scrollWidth;
      });
      onCleanup(() => window.cancelAnimationFrame(frame));
    });
  }

  protected pointDescription(point: ActivityPoint): string {
    let realtime = 'unavailable';
    let scheduled = 'unavailable';
    if (point.realtime !== undefined) {
      realtime = this.numberFormat.format(point.realtime);
    }
    if (point.scheduled !== undefined) {
      scheduled = this.numberFormat.format(point.scheduled);
    }
    return `${point.day} ${point.time}\nActive GTFS-RT messages: ${realtime}\nActive GTFS-S trips: ${scheduled}`;
  }
}

function countTrips(counts: Record<string, number> | undefined, agencyId: string): number | undefined {
  if (counts === undefined) {
    return undefined;
  }
  if (agencyId !== '') {
    const count = counts[agencyId];
    if (count !== undefined) {
      return count;
    }
    return 0;
  }
  let total = 0;
  for (const count of Object.values(counts)) {
    total += count;
  }
  return total;
}
