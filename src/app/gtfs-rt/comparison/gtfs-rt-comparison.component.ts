import { DatePipe, DecimalPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, LOCALE_ID, computed, effect, inject, input, output, signal, viewChild } from '@angular/core';
import type { GtfsRtStaticMonthlyReportDto } from '../dto/monthly-report.dto';

export interface ActivityMeasurement {
  readonly day: string;
  readonly time: string;
}

interface ActivityPoint extends ActivityMeasurement {
  readonly realtime: number | undefined;
  readonly scheduled: number | undefined;
  readonly coverageRealtime: number | undefined;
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
  readonly selectable = input(false);
  readonly selectedMeasurement = input<ActivityMeasurement>();
  readonly measurementSelected = output<ActivityMeasurement | undefined>();

  private readonly scroller = viewChild<ElementRef<HTMLDivElement>>('activityScroll');
  private readonly locale = inject(LOCALE_ID);
  private readonly numberFormat = new Intl.NumberFormat(this.locale);
  private readonly percentFormat = new Intl.NumberFormat(this.locale, { style: 'percent', maximumFractionDigits: 1 });
  protected readonly tooltip = signal<ActivityTooltip | undefined>(undefined);
  protected readonly showAllHours = signal(false);
  protected readonly highlightHour = signal(false);
  protected readonly showPercentage = signal(false);
  protected readonly comparisonHourLabel = computed(() => {
    const hour = String(this.comparisonHour()).padStart(2, '0');
    return `${hour}:00`;
  });

  private readonly reportedPoints = computed(() => {
    const agencyId = this.agencyId();
    const showAllHours = this.showAllHours();
    const months = Array.from(this.reports().entries()).sort(([left], [right]) => left.localeCompare(right));
    const points = months.flatMap(([month, report]) => reportMonthPoints(month, report, agencyId, showAllHours));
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

    const realtime = this.realtime();
    points.splice(index, replaceCount, {
      day, time, realtime, scheduled: this.scheduled(), coverageRealtime: realtime, isNow: true, showHourLabel: true
    });
    return points;
  });

  readonly adjacentMeasurements = computed(() => {
    const selection = this.selectedMeasurement();
    let selectedTime = this.day() + this.time();
    if (selection !== undefined) {
      selectedTime = selection.day + selection.time;
    }

    let previous: ActivityPoint | undefined;
    let next: ActivityPoint | undefined;
    for (const point of this.points()) {
      if (!point.isNow) {
        const count = point.realtime ?? point.scheduled;
        if (count === undefined) {
          continue;
        }
      }
      const pointTime = point.day + point.time;
      if (pointTime < selectedTime) {
        previous = point;
      } else if (pointTime > selectedTime) {
        next = point;
        break;
      }
    }
    return { previous, next };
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
    const highlightedTime = this.highlightHour() ? this.comparisonHourLabel() : undefined;
    const interactive = this.selectable();
    const percentage = this.showPercentage();
    const selection = this.selectedMeasurement();
    const points = this.points();
    let selectedPoint = points.find(point => point.isNow);
    if (selection !== undefined) {
      selectedPoint = points.find(point => point.day === selection.day && point.time === selection.time);
    }
    const days: { day: string; snapshotCount: number; gapBefore: boolean }[] = [];
    let gapCount = 0;
    const snapshots = points.map(point => {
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
      let coverageHeight: number | undefined;
      const ratio = activityCoverageRatio(point.coverageRealtime, point.scheduled);
      if (ratio !== undefined) {
        coverage = this.percentFormat.format(ratio);
        coverageHeight = ratio * 100;
      }

      const selected = point === selectedPoint;
      let dimmed = false;
      if (highlightedTime !== undefined && !selected && !point.isNow) {
        dimmed = point.time !== highlightedTime;
      }

      let realtimeLabel = this.countLabel(point.realtime);
      if (percentage) {
        realtimeLabel = this.countLabel(point.coverageRealtime);
      }
      const scheduledLabel = this.countLabel(point.scheduled);
      let heading = `${point.day} ${point.time}`;
      if (point.isNow) {
        heading = `${interactive ? 'Current feed' : 'Selected'} · ${heading}`;
      }
      const description = `${heading}\nActive GTFS-RT messages: ${realtimeLabel}\nActive GTFS-S trips: ${scheduledLabel}\nCoverage: ${coverage}`;
      const tabStop = selected || (selectedPoint === undefined && point.isNow);
      return { point, realtimeHeight, scheduledHeight, coverageHeight, description, startsDay, gapBefore, dimmed, selected, tabStop };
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
    const selected = scroller.querySelector<HTMLElement>('.activity-bars[tabindex="0"]')?.parentElement;
    if (!selected) {
      return;
    }
    this.centerMeasurementColumn(scroller, selected);
  }

  public selectAdjacentMeasurement(direction: -1 | 1): void {
    const neighbors = this.adjacentMeasurements();
    const point = direction === -1 ? neighbors.previous : neighbors.next;
    if (point === undefined) {
      return;
    }
    this.emitMeasurementSelection(point);
    const scroller = this.scroller()?.nativeElement;
    if (scroller === undefined) {
      return;
    }
    const index = this.points().indexOf(point);
    const column = scroller.querySelectorAll<HTMLElement>('.activity-snapshot-cell').item(index);
    if (column !== null) {
      this.centerMeasurementColumn(scroller, column);
    }
  }

  private centerMeasurementColumn(scroller: HTMLElement, selected: HTMLElement): void {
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

  protected selectMeasurement(point: ActivityPoint, event: Event): void {
    if (!this.selectable()) {
      return;
    }
    event.preventDefault();
    this.emitMeasurementSelection(point);
  }

  private emitMeasurementSelection(point: ActivityPoint): void {
    if (point.isNow) {
      this.measurementSelected.emit(undefined);
      return;
    }
    this.measurementSelected.emit({ day: point.day, time: point.time });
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
  month: string, report: GtfsRtStaticMonthlyReportDto, agencyId: string, showAllHours: boolean
): ActivityPoint[] {
  const points: ActivityPoint[] = [];
  const reportDays = report.report_days;
  if (!reportDays) {
    return points;
  }

  const firstHour = showAllHours ? 0 : 6;
  const endHour = showAllHours ? 23 : 20;
  for (const dayKey of Object.keys(reportDays).sort()) {
    const day = `${month}-${dayKey}`;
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
      const coverageRealtime = countTrips(realtimeSnapshots?.[snapshotKey], agencyId);
      let realtime = coverageRealtime;
      if (agencyId === '') {
        realtime = snapshot?.total_active_rows_no ?? coverageRealtime;
      }

      points.push({
        day,
        time: `${hourLabel}:00`,
        realtime,
        scheduled: countTrips(staticSnapshots?.[snapshotKey], agencyId),
        coverageRealtime,
        isNow: false,
        showHourLabel: [6, 12, 18].includes(hour)
      });
    }
  }
  return points;
}

export function activityCoverageRatio(realtime: number | undefined, scheduled: number | undefined): number | undefined {
  if (realtime === undefined) {
    return undefined;
  }
  if (scheduled === undefined) {
    return undefined;
  }
  if (scheduled <= 0) {
    return undefined;
  }
  const ratio = Math.min(realtime / scheduled, 1);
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
