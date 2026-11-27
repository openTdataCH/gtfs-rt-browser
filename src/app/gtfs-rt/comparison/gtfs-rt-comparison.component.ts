import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, LOCALE_ID, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import type { GtfsRtStaticMonthlyReportDto } from '../dto/monthly-report.dto';

interface ActivityPoint {
  readonly day: string;
  readonly time: string;
  readonly realtime: number | undefined;
  readonly scheduled: number | undefined;
  readonly isNow: boolean;
  readonly showHourLabel: boolean;
}

interface ActivityTooltip {
  readonly anchor: HTMLElement;
  readonly description: string;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly below: boolean;
}

interface EarlierHour {
  readonly day: string;
  readonly hour: number;
}

@Component({
  selector: 'app-gtfs-rt-comparison',
  imports: [DatePipe, DecimalPipe],
  templateUrl: './gtfs-rt-comparison.component.html',
  styleUrl: './gtfs-rt-comparison.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class GtfsRtComparisonComponent {
  readonly reports = input.required<ReadonlyMap<string, GtfsRtStaticMonthlyReportDto>>();
  readonly day = input.required<string>();
  readonly time = input.required<string>();
  readonly comparisonHour = input.required<number>();
  readonly agencyId = input.required<string>();
  readonly realtime = input<number>();
  readonly scheduled = input<number>();

  private readonly scroller = viewChild<ElementRef<HTMLDivElement>>('activityScroll');
  private readonly locale = inject(LOCALE_ID);
  private readonly numberFormat = new Intl.NumberFormat(this.locale);
  private readonly percentFormat = new Intl.NumberFormat(this.locale, { style: 'percent', maximumFractionDigits: 1 });
  protected readonly tooltip = signal<ActivityTooltip | undefined>(undefined);
  protected readonly showAllHours = signal(false);
  protected readonly compareSameHour = signal(false);
  protected readonly comparisonHourLabel = computed(() => {
    const hour = String(this.comparisonHour()).padStart(2, '0');
    return `${hour}:00`;
  });

  private readonly reportedPoints = computed(() => {
    const agencyId = this.agencyId();
    const showAllHours = this.showAllHours();
    let comparison: EarlierHour | undefined = undefined;
    if (this.compareSameHour()) {
      comparison = { day: this.day(), hour: this.comparisonHour() };
    }
    const months = Array.from(this.reports().entries()).sort(([left], [right]) => left.localeCompare(right));
    const points = months.flatMap(([month, report]) => reportMonthPoints(month, report, agencyId, showAllHours, comparison));
    return points;
  });

  private readonly points = computed(() => {
    const points = this.reportedPoints().slice();
    const day = this.day();
    const time = this.time();
    const selectedTime = day + time;
    let index = points.findIndex(point => point.day + point.time >= selectedTime);
    if (index === -1) {
      index = points.length;
    }

    let replaceCount = 0;
    const next = points[index];
    if (next !== undefined) {
      if (next.day + next.time === selectedTime) {
        replaceCount = 1;
      }
    }

    points.splice(index, replaceCount, {
      day, time, realtime: this.realtime(), scheduled: this.scheduled(), isNow: true, showHourLabel: true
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

  protected readonly chart = computed(() => {
    const maximum = this.axisMaximum();
    const addDayGaps = !this.showAllHours();
    const days: { day: string; snapshotCount: number; gapBefore: boolean }[] = [];
    let gapCount = 0;
    const snapshots = this.points().map(point => {
      const lastDay = days.at(-1);
      let startsDay = false;
      let gapBefore = false;
      if (lastDay?.day === point.day) {
        lastDay.snapshotCount += 1;
      } else {
        startsDay = true;
        if (lastDay !== undefined) {
          gapBefore = addDayGaps;
        }
        days.push({ day: point.day, snapshotCount: 1, gapBefore });
        if (gapBefore) {
          gapCount += 1;
        }
      }

      let realtimeHeight = 0;
      let scheduledHeight = 0;
      if (point.realtime !== undefined) {
        realtimeHeight = point.realtime / maximum * 100;
      }
      if (point.scheduled !== undefined) {
        scheduledHeight = point.scheduled / maximum * 100;
      }

      let coverage = '—';
      const ratio = coverageRatio(point);
      if (ratio !== undefined) {
        coverage = this.percentFormat.format(ratio);
      }

      const realtimeLabel = this.countLabel(point.realtime);
      const scheduledLabel = this.countLabel(point.scheduled);
      let heading = `${point.day} ${point.time}`;
      if (point.isNow) {
        heading = `Selected · ${heading}`;
      }
      const description = `${heading}\nActive GTFS-RT messages: ${realtimeLabel}\nActive GTFS-S trips: ${scheduledLabel}\nCoverage: ${coverage}`;
      return { point, realtimeHeight, scheduledHeight, description, startsDay, gapBefore };
    });
    return { snapshots, days, gapCount };
  });

  constructor() {
    const refreshTooltip = () => this.refreshTooltip();
    window.addEventListener('scroll', refreshTooltip, true);
    window.addEventListener('resize', refreshTooltip);
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('scroll', refreshTooltip, true);
      window.removeEventListener('resize', refreshTooltip);
    });
    effect(onCleanup => {
      this.reportedPoints();
      this.day();
      this.time();
      if (this.scroller() === undefined) {
        return;
      }
      const frame = window.requestAnimationFrame(() => this.scrollToSelectedMeasurement());
      onCleanup(() => window.cancelAnimationFrame(frame));
    });
  }

  protected scrollToSelectedMeasurement(): void {
    const scroller = this.scroller()?.nativeElement;
    if (scroller === undefined) {
      return;
    }
    const selected = scroller.querySelector<HTMLElement>('.activity-snapshot-cell.activity-now');
    if (!selected) {
      return;
    }
    const viewport = scroller.getBoundingClientRect();
    const column = selected.getBoundingClientRect();
    const selectedCenter = scroller.scrollLeft + column.left - viewport.left + column.width / 2;
    scroller.scrollLeft = selectedCenter - scroller.clientWidth / 2;
  }

  protected showTooltip(event: Event): void {
    const bar = this.snapshotBar(event.target);
    if (!bar) {
      return;
    }
    const description = bar.getAttribute('aria-label');
    if (!description) {
      return;
    }
    this.positionTooltip(bar, description);
  }

  protected focusAdjacentSnapshot(event: Event, direction: -1 | 1): void {
    const currentBar = this.snapshotBar(event.target);
    if (!currentBar) {
      return;
    }
    const cell = currentBar.parentElement;
    let adjacent = direction === -1 ? cell?.previousElementSibling : cell?.nextElementSibling;
    if (adjacent?.classList.contains('activity-day-gap')) {
      adjacent = direction === -1 ? adjacent.previousElementSibling : adjacent.nextElementSibling;
    }
    const bar = adjacent?.querySelector<HTMLElement>('.activity-bars');
    if (!bar) {
      return;
    }
    event.preventDefault();
    bar.focus();
  }

  private refreshTooltip(): void {
    const tooltip = this.tooltip();
    if (tooltip === undefined) {
      return;
    }
    if (tooltip.anchor === document.activeElement) {
      this.positionTooltip(tooltip.anchor, tooltip.description);
    } else {
      this.hideTooltip();
    }
  }

  private positionTooltip(target: HTMLElement, description: string): void {
    const bounds = target.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const margin = 8;
    const width = Math.min(240, viewportWidth - 2 * margin);
    const center = (bounds.left + bounds.right) / 2;
    const left = Math.min(Math.max(margin, center - width / 2), viewportWidth - width - margin);
    const below = bounds.top < 120;
    let top = bounds.top - margin;
    if (below) {
      top = bounds.bottom + margin;
    }
    this.tooltip.set({ anchor: target, description, left, top, width, below });
  }

  protected hideHoveredTooltip(event: PointerEvent): void {
    const bar = this.snapshotBar(event.target);
    if (!bar) {
      return;
    }
    if (bar === document.activeElement) {
      return;
    }
    const nextTarget = event.relatedTarget;
    if (nextTarget instanceof Node) {
      if (bar.contains(nextTarget)) {
        return;
      }
    }
    this.hideTooltip();
  }

  protected hideTooltip(): void {
    this.tooltip.set(undefined);
  }

  private snapshotBar(target: EventTarget | null): HTMLElement | null {
    if (target instanceof Element) {
      return target.closest<HTMLElement>('.activity-bars');
    }
    return null;
  }

  private countLabel(count: number | undefined): string {
    if (count === undefined) {
      return '—';
    }
    return this.numberFormat.format(count);
  }
}

function reportMonthPoints(
  month: string, report: GtfsRtStaticMonthlyReportDto, agencyId: string, showAllHours: boolean, comparison?: EarlierHour
): ActivityPoint[] {
  const points: ActivityPoint[] = [];
  const reportDays = report.report_days;
  if (!reportDays) {
    return points;
  }

  let firstHour = showAllHours ? 0 : 6;
  let endHour = showAllHours ? 23 : 20;
  if (comparison !== undefined) {
    firstHour = comparison.hour;
    endHour = comparison.hour;
  }
  for (const dayKey of Object.keys(reportDays).sort()) {
    const day = `${month}-${dayKey}`;
    if (comparison !== undefined) {
      if (day >= comparison.day) {
        continue;
      }
    }
    const date = new Date(`${day}T00:00:00Z`);
    if ([0, 6].includes(date.getUTCDay())) {
      continue;
    }

    const snapshots = reportDays[dayKey];
    if (!snapshots) {
      continue;
    }
    const lastHourKey = Object.keys(snapshots).sort().at(-1);
    if (lastHourKey === undefined) {
      continue;
    }
    const lastHour = Math.min(Number(lastHourKey.slice(0, 2)), endHour);
    const realtimeSnapshots = report.gtfs_rt_active_by_agency?.[dayKey];
    const staticSnapshots = report.trips_active_by_agency?.[dayKey];

    for (let hour = firstHour; hour <= lastHour; hour++) {
      const hourLabel = String(hour).padStart(2, '0');
      const snapshotKey = `${hourLabel}00`;
      const snapshot = snapshots[snapshotKey];
      if (comparison !== undefined) {
        if (snapshot === undefined) {
          continue;
        }
      }
      const realtimeByAgency = realtimeSnapshots?.[snapshotKey];
      let realtime = snapshot?.total_active_rows_no;
      if (agencyId !== '') {
        realtime = countTrips(realtimeByAgency, agencyId);
      } else if (realtime === undefined) {
        realtime = countTrips(realtimeByAgency, agencyId);
      }

      points.push({
        day,
        time: `${hourLabel}:00`,
        realtime,
        scheduled: countTrips(staticSnapshots?.[snapshotKey], agencyId),
        isNow: false,
        showHourLabel: [6, 12, 18].includes(hour)
      });
    }
  }
  return points;
}

function coverageRatio(point: ActivityPoint): number | undefined {
  if (point.realtime === undefined) {
    return undefined;
  }
  if (point.scheduled === undefined) {
    return undefined;
  }
  if (point.scheduled <= 0) {
    return undefined;
  }
  const ratio = point.realtime / point.scheduled;
  return ratio;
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
