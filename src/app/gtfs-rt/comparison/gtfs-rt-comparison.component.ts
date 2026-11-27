import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, LOCALE_ID, computed, effect, inject, input, signal, viewChild } from '@angular/core';
import type { GtfsRtStaticMonthlyReportDto } from '../dto/monthly-report.dto';

interface ActivityPoint {
  readonly day: string;
  readonly time: string;
  readonly realtime: number | undefined;
  readonly scheduled: number | undefined;
  readonly isNow: boolean;
  readonly tick: 'day' | 'hour' | undefined;
}

interface ActivityTooltip {
  readonly anchor: HTMLElement;
  readonly description: string;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly below: boolean;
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
  readonly agencyId = input.required<string>();
  readonly realtime = input<number>();
  readonly scheduled = input<number>();

  private readonly scroller = viewChild<ElementRef<HTMLDivElement>>('activityScroll');
  private readonly locale = inject(LOCALE_ID);
  private readonly numberFormat = new Intl.NumberFormat(this.locale);
  private readonly percentFormat = new Intl.NumberFormat(this.locale, { style: 'percent', maximumFractionDigits: 1 });
  protected readonly tooltip = signal<ActivityTooltip | undefined>(undefined);

  private readonly history = computed(() => {
    const roundedTime = new Date(`${this.day()}T${this.time()}:00Z`);
    if (roundedTime.getUTCMinutes() === 0) {
      roundedTime.setUTCHours(roundedTime.getUTCHours() - 1);
    }
    roundedTime.setUTCMinutes(0);
    const latestDay = roundedTime.toISOString().slice(0, 10);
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
      const snapshots = report?.report_days?.[dayKey];
      if (snapshots === undefined) {
        continue;
      }
      const realtimeSnapshots = report?.gtfs_rt_active_by_agency?.[dayKey];
      const staticSnapshots = report?.trips_active_by_agency?.[dayKey];
      let lastHour = 23;
      if (day === latestDay) {
        lastHour = roundedTime.getUTCHours();
      }

      for (let hour = 0; hour <= lastHour; hour++) {
        const hourLabel = String(hour).padStart(2, '0');
        const snapshotKey = `${hourLabel}00`;
        const realtimeByAgency = realtimeSnapshots?.[snapshotKey];
        let realtime = snapshots[snapshotKey]?.total_active_rows_no;
        if (agencyId !== '') {
          realtime = countTrips(realtimeByAgency, agencyId);
        } else if (realtime === undefined) {
          realtime = countTrips(realtimeByAgency, agencyId);
        }
        let tick: ActivityPoint['tick'] = undefined;
        if (hour === 0) {
          tick = 'day';
        } else if (hour % 6 === 0) {
          tick = 'hour';
        }
        points.push({
          day,
          time: `${hourLabel}:00`,
          realtime,
          scheduled: countTrips(staticSnapshots?.[snapshotKey], agencyId),
          isNow: false,
          tick
        });
      }
    }
    return points;
  });

  private readonly points = computed(() => {
    const points = this.history().slice();
    points.push({
      day: this.day(), time: this.time(), realtime: this.realtime(), scheduled: this.scheduled(), isNow: true, tick: 'day'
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

  protected readonly stacks = computed(() => {
    const maximum = this.axisMaximum();
    return this.points().map(point => {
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
      const description = `${point.day} ${point.time}\nActive GTFS-RT messages: ${realtimeLabel}\nActive GTFS-S trips: ${scheduledLabel}\nCoverage: ${coverage}`;
      return { point, realtimeHeight, scheduledHeight, description };
    });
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
    const adjacent = direction === -1 ? cell?.previousElementSibling : cell?.nextElementSibling;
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
