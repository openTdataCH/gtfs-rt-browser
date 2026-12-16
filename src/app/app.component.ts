import { CdkVirtualScrollViewport, ScrollingModule } from '@angular/cdk/scrolling';
import { DatePipe, DecimalPipe, Location, NgTemplateOutlet, PercentPipe } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, ElementRef, afterRenderEffect, computed, effect, inject, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import type { Position } from 'geojson';
import { activityCoverageRatio, GtfsRtComparisonComponent, type ActivityMeasurement } from './gtfs-rt/comparison/gtfs-rt-comparison.component';
import { APP_URLS } from './config';
import { MapComponent } from './map/map.component';
import type { TripPositionUpdate } from './map/trip-position';
import { resultShapeEdgeIds, type ShapesGraphMappings } from './map/shapes-graph';
import { BusinessOrganisationDto, FeedMetadataDto, GoRealtimeAgencyDto, GoRealtimeIdentifiers } from './gtfs-rt/dto';
import type { GtfsRtFeedSource } from './gtfs-rt/dto/feed-source.dto';
import type { GtfsRtStaticMonthlyReportDto } from './gtfs-rt/dto/monthly-report.dto';
import { StopTimeUpdate, TripUpdate } from './gtfs-rt/models';
import { GtfsRtStreamService } from './gtfs-rt/services';
import { GtfsRtMonthlyReportService } from './gtfs-rt/services/gtfs-rt-monthly-report.service';
import { extendedRouteTypeLabel } from './gtfs-static/route-types';
import { AgencyJSON, CalendarJSON, GtfsDayTripTimelineRow, RouteJSON, StopJSON, TripDetailResponseJSON } from './gtfs-static/dto';
import { GtfsStaticService } from './gtfs-static/gtfs-static.service';

const TIMELINE_CELL_MINUTES = 15;
const TIMELINE_CELL_WIDTH = 100;
const TIMELINE_LEAD_MINUTES = 60;
const TIMELINE_START_MINUTES = 3 * 60;
const TIMELINE_END_MINUTES = 27 * 60;
const NOW_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const WITHOUT_REALTIME_AND_STATIC_LABEL = 'Operators with no active GTFS-RT and no GTFS-static entry';
const NOT_LISTED_IN_GO_REALTIME_LABEL = 'GTFS-RT operators not listed in GO-realtime';
const STATIC_WITHOUT_REALTIME_SECTION_ID = 'static-without-realtime';

type TripView = 'operators' | 'timeline' | 'map' | 'errors';

const TRIP_VIEW_PATHS: Record<TripView, string> = {
  operators: '/agency',
  timeline: '/timeline',
  map: '/map',
  errors: '/'
};

interface ParseState {
  readonly status: 'idle' | 'loading' | 'complete' | 'error';
  readonly processed: number;
  readonly count: number;
  readonly elapsedMs: number;
  readonly message: string;
}

interface AppBuildInfo {
  readonly commit: string;
  readonly builtAt: string;
}

type FeedSource = GtfsRtFeedSource & {
  readonly error?: string;
  readonly snapshotTime?: string;
  readonly snapshotLabel?: string;
};

interface TimelineRow {
  readonly item: TripUpdate;
  readonly index: number;
  readonly left: number;
  readonly width: number;
  readonly blockVisible: boolean;
}

interface AgencyActivityRow {
  readonly agencyId: string;
  readonly name: string | undefined;
  readonly linkLabel: string;
  readonly staticAgencyWithoutRealtime: boolean;
  readonly missingFromStaticFeed: boolean;
  readonly realtime: number | undefined;
  readonly scheduled: number | undefined;
  readonly coverage: number | undefined;
  readonly unlistedRealtimeMessages?: number;
  readonly sboid?: string;
}

interface GoRealtimeSummaryMetric {
  readonly id: 'total' | 'withoutRealtime' | 'withoutRealtimeAndStatic' | 'notListedInGoRealtime';
  readonly label: string;
  readonly count: number | undefined;
  readonly tone?: 'warning' | 'danger';
}

interface AgencyOption {
  readonly key: string;
  readonly agencyId: string;
  readonly sboid: string;
  readonly name: string;
  readonly count: number;
}

interface StaticTripState {
  readonly key?: string;
  readonly status: 'idle' | 'loading' | 'loaded' | 'error';
  readonly detail?: TripDetailResponseJSON;
  readonly message?: string;
}

interface StopTableRow {
  readonly key: string;
  readonly sequence?: number;
  readonly stopId: string;
  readonly name?: string;
  readonly relationship: string;
  readonly arrival?: string;
  readonly departure?: string;
  readonly delay?: number;
  readonly isSkipped: boolean;
  readonly progressMinute?: number;
  readonly arrivalMinute?: number;
  readonly departureMinute?: number;
  readonly longitude?: number;
  readonly latitude?: number;
}

interface ServiceCalendarMonth {
  readonly key: string;
  readonly label: string;
  readonly days: { date: string; day: number; active: boolean; selected: boolean }[];
  readonly leadingDays: readonly number[];
}

@Component({
  selector: 'app-root',
  imports: [ScrollingModule, DatePipe, DecimalPipe, NgTemplateOutlet, PercentPipe, MapComponent, GtfsRtComparisonComponent],
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
  changeDetection: ChangeDetectionStrategy.OnPush
})
export class AppComponent {
  private readonly stream = inject(GtfsRtStreamService);
  private readonly monthlyReports = inject(GtfsRtMonthlyReportService);
  private readonly gtfsStatic = inject(GtfsStaticService);
  private readonly location = inject(Location);
  private readonly destroyRef = inject(DestroyRef);
  private readonly browserNow = signal(Date.now());
  private readonly timelineScroll = viewChild<ElementRef<HTMLDivElement>>('timelineScroll');
  private readonly messageViewport = viewChild<CdkVirtualScrollViewport>('messageViewport');
  private readonly serviceCalendarScroll = viewChild<ElementRef<HTMLDivElement>>('serviceCalendarScroll');
  private readonly stopTimesScroll = viewChild<ElementRef<HTMLDivElement>>('stopTimesScroll');
  private readonly agencyTrigger = viewChild<ElementRef<HTMLButtonElement>>('agencyTrigger');
  private readonly agencyPicker = viewChild<ElementRef<HTMLDivElement>>('agencyPicker');
  private readonly agencyResults = viewChild<ElementRef<HTMLUListElement>>('agencyResults');
  private readonly agencyActivityList = viewChild<ElementRef<HTMLDivElement>>('agencyActivityList');
  protected readonly operatorsComparison = viewChild(GtfsRtComparisonComponent);
  private readonly initialQuery = new URLSearchParams(window.location.search);
  private readonly query = signal(window.location.search);
  private readonly timeOverride = computed(() => {
    const time = new URLSearchParams(this.query()).get('time');
    if (time === null) {
      return undefined;
    }
    return normalizeNowTime(time);
  });
  private readonly feedSource = feedSourceFromQuery(window.location.search);
  private pendingAgency = this.initialQuery.get('agency')?.trim() || undefined;
  private feedSubscription?: Subscription;
  private monthlyReportController?: AbortController;
  private filterResetTimer?: number;
  private startedAt = 0;

  protected readonly title = 'GTFS-RT Browser';
  protected readonly buildInfo = readBuildInfo();
  protected readonly buildCommitUrl = this.buildInfo
    ? `https://github.com/openTdataCH/gtfs-rt-browser/commit/${this.buildInfo.commit}`
    : undefined;
  protected readonly buildTimeLabel = this.buildInfo
    ? formatBuildTime(this.buildInfo.builtAt)
    : undefined;
  protected readonly snapshotLabel = this.feedSource.snapshotLabel;
  protected readonly isLatestFeed = this.feedSource.url === APP_URLS.gtfsRtFeed;
  protected readonly parseState = signal<ParseState>(emptyParseState('idle'));
  protected readonly activeView = signal<TripView>(this.viewFromLocation());
  protected readonly metadata = signal<FeedMetadataDto | undefined>(undefined);
  protected readonly feedNow = computed(() => {
    const timestamp = this.metadata()?.timestamp;
    return timestamp === undefined ? undefined : new Date(timestamp * 1000);
  });
  protected readonly feedTimeOffsetMinutes = computed(() => {
    const now = this.feedNow();
    return now === undefined ? undefined : Math.round((now.getTime() - this.browserNow()) / 60_000);
  });
  protected readonly roundedFeedTime = computed(() => {
    const timestamp = this.metadata()?.timestamp;
    if (timestamp === undefined) {
      return undefined;
    }
    const roundedTimestamp = Math.round(timestamp / 60) * 60;
    return swissSearchDateTime(roundedTimestamp);
  });
  private readonly operatorsFeedTime = computed(() => {
    if (this.activeView() !== 'operators') {
      return undefined;
    }
    return this.roundedFeedTime();
  });
  protected readonly comparisonDay = computed(() => {
    const feedTime = this.operatorsFeedTime();
    if (feedTime !== undefined) {
      return feedTime.day;
    }
    return this.metadata()?.feedDay;
  });
  protected readonly nowTime = signal(this.readNowTime(this.browserNow()));
  protected readonly comparisonTime = computed(() => {
    const feedTime = this.operatorsFeedTime();
    if (feedTime !== undefined) {
      return feedTime.time;
    }
    return this.nowTime();
  });
  protected readonly comparisonHour = computed(() => {
    const hour = Number(this.comparisonTime().slice(0, 2));
    if (this.activeView() === 'operators' || this.timeOverride() !== undefined) {
      return hour;
    }
    const previousHour = (hour + 23) % 24;
    return previousHour;
  });
  protected readonly nowTimeDraft = signal(this.nowTime());
  protected readonly nowTimeInvalid = signal(false);
  protected readonly nowDayMinute = computed(() => {
    const [hours, minutes] = this.comparisonTime().split(':').map(Number);
    const minute = hours * 60 + minutes;
    const feedTime = this.operatorsFeedTime();
    if (feedTime !== undefined) {
      if (feedTime.day !== this.metadata()?.feedDay) {
        return minute + 1_440;
      }
      return minute;
    }
    return minute < TIMELINE_START_MINUTES ? minute + 1_440 : minute;
  });
  protected readonly items = signal<readonly TripUpdate[]>([]);
  protected readonly timelineStatus = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly timelineError = signal<string | undefined>(undefined);
  protected readonly staticTripCountsByAgency = signal<ReadonlyMap<string, number>>(new Map());
  protected readonly staticTripTimeRangesByAgency = signal<ReadonlyMap<string, readonly number[]>>(new Map());
  protected readonly monthlyActivityReports = signal<ReadonlyMap<string, GtfsRtStaticMonthlyReportDto>>(new Map());
  protected readonly selectedAgencyMeasurement = signal<ActivityMeasurement | undefined>(undefined);
  protected readonly showAgencyActivityPercentage = signal(false);
  protected readonly agencyActivitySearch = signal('');
  protected readonly showGoRealtimeWithoutMessages = signal(false);
  protected readonly hideFullAgencyCoverage = signal(false);
  protected readonly snapshotNeighbors = computed(() => {
    const current = this.feedSource.snapshotId;
    let previous: string | undefined;
    let next: string | undefined;
    if (current === undefined) {
      return { previous, next };
    }

    for (const [month, report] of this.monthlyActivityReports()) {
      for (const [day, snapshots] of Object.entries(report.report_days ?? {})) {
        for (const [time, entry] of Object.entries(snapshots)) {
          if (!entry.gtfs_rt_filename) {
            continue;
          }
          const snapshot = `${month}-${day}-${time}`;
          if (snapshot < current && (previous === undefined || snapshot > previous)) {
            previous = snapshot;
          }
          if (snapshot > current && (next === undefined || snapshot < next)) {
            next = snapshot;
          }
        }
      }
    }
    return { previous, next };
  });
  protected readonly staticOnlyTripsByAgency = signal<ReadonlyMap<string, readonly GtfsDayTripTimelineRow[]>>(new Map());
  protected readonly staticOnlyRoutesByRowid = signal<ReadonlyMap<number, RouteJSON>>(new Map());
  protected readonly stopsById = signal<ReadonlyMap<string, StopJSON>>(new Map());
  private readonly agenciesById = signal<ReadonlyMap<string, AgencyJSON> | undefined>(undefined);
  private readonly organisationsByAgencyId = signal<ReadonlyMap<string, BusinessOrganisationDto>>(new Map());
  private readonly goRealtimeAgencies = signal<readonly GoRealtimeAgencyDto[]>([]);
  private readonly goRealtimeIdentifiers = signal<GoRealtimeIdentifiers | undefined>(undefined);
  private readonly goRealtimeByAgencyId = computed(() => {
    const byAgencyId = new Map<string, GoRealtimeAgencyDto>();
    for (const agency of this.goRealtimeAgencies()) {
      if (!byAgencyId.has(agency.agencyId)) {
        byAgencyId.set(agency.agencyId, agency);
      }
    }
    return byAgencyId;
  });
  protected readonly stopsLookupError = signal<string | undefined>(undefined);
  private readonly shapesGraphMappings = signal<ShapesGraphMappings | undefined>(undefined);
  private readonly scheduledTripsByAgency = signal<ReadonlyMap<string, readonly GtfsDayTripTimelineRow[]>>(new Map());
  protected readonly shapesGraphStatus = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly shapesGraphError = signal<string | undefined>(undefined);
  protected readonly staticTripState = signal<StaticTripState>({ status: 'idle' });
  protected readonly selectedId = signal<string | undefined>(undefined);
  protected readonly mapTripFocusRequest = signal(0);
  protected readonly selectedPosition = signal<TripPositionUpdate | undefined>(undefined);
  protected readonly searchTerm = signal(this.initialQuery.get('q') ?? '');
  protected readonly agencyFilter = signal('');
  protected readonly unmatchedAgency = signal<string | undefined>(undefined);
  protected readonly agencySearch = signal('');
  protected readonly minimumAgencyMessages = 20;
  protected readonly hideLowCountAgencies = signal(false);
  private readonly selectedAgencyOptionKey = signal<string | undefined>(undefined);
  private readonly activeAgencyOptionKey = signal<string | undefined>(undefined);
  protected readonly routeTypeFilter = signal(routeTypeFromQuery(this.initialQuery.get('route_type')));
  protected readonly relationshipFilter = signal(statusFromQuery(this.initialQuery.get('status')));
  private readonly activeTripsPreference = signal(booleanFromQuery(this.initialQuery.get('active'), true));
  protected readonly showStaticOnlyTrips = signal(booleanFromQuery(this.initialQuery.get('show_static')));
  protected readonly groupByRouteShortName = signal(false);
  protected readonly expandedRouteShortNames = signal<ReadonlySet<string>>(new Set());
  protected readonly filtersExpanded = signal(false);
  private readonly timelineViewControlsExpanded = signal(window.matchMedia('(min-width: 768px)').matches);
  private readonly mapViewControlsExpanded = signal(false);
  protected readonly timelineControlsExpanded = computed(() => {
    if (this.activeView() === 'map') {
      return this.mapViewControlsExpanded();
    }
    return this.timelineViewControlsExpanded();
  });
  protected readonly activeTripsOnly = computed(() => {
    if (this.activeView() === 'errors') {
      return false;
    }
    if (this.timelineStatus() === 'error') {
      return false;
    }
    return this.activeTripsPreference();
  });
  protected readonly homeHref = this.location.prepareExternalUrl('/');
  protected readonly operatorsHref = computed(() => this.location.prepareExternalUrl(TRIP_VIEW_PATHS.operators + this.query()));
  protected readonly timelineHref = computed(() => this.location.prepareExternalUrl(TRIP_VIEW_PATHS.timeline + this.query()));
  protected readonly mapHref = computed(() => this.location.prepareExternalUrl(TRIP_VIEW_PATHS.map + this.query()));

  protected readonly timelineItems = computed(() => {
    const realtime = this.items();
    const agencyId = this.agencyFilter();
    if (!agencyId || !this.showStaticOnlyTrips() || this.timelineStatus() !== 'ready') return realtime;
    const staticTrips = this.staticOnlyTripsByAgency().get(agencyId);
    if (!staticTrips?.length) return realtime;
    const routes = this.staticOnlyRoutesByRowid();
    const example = realtime.find((item) => item.agencyId === agencyId);
    const feedDay = this.metadata()?.feedDay;
    if (!feedDay) return realtime;
    const staticOnly = staticTrips.flatMap((trip) => {
      const route = routes.get(trip.route_rowid);
      if (!route) return [];
      return [new TripUpdate({
        entityId: `static:${feedDay}:${trip.trip_id}`,
        staticOnly: true,
        trip: { tripId: trip.trip_id, routeId: route.route_id,
          startDate: feedDay.replaceAll('-', ''), scheduleRelationship: 'SCHEDULED' },
        stopTimeUpdates: [],
        agencyId,
        agency: this.agenciesById()?.get(agencyId) ?? example?.dto.agency,
        businessOrganisation: this.organisationsByAgencyId().get(agencyId) ?? example?.dto.businessOrganisation,
        route,
        goRealtimeStatus: example?.dto.goRealtimeStatus ?? 'unknown',
        staticTripAvailable: true,
        timeline: { departureDayMinutes: trip.departure_day_minutes,
          arrivalDayMinutes: trip.arrival_day_minutes }
      })];
    });
    return [...realtime, ...staticOnly].sort((left, right) =>
      (left.departureDayMinutes ?? Infinity) - (right.departureDayMinutes ?? Infinity));
  });
  private readonly activeRealtimeMessagesByAgency = computed(() => {
    if (this.timelineStatus() !== 'ready') {
      return undefined;
    }
    const countsByAgency = new Map<string, number>();
    for (const item of this.items()) {
      if (this.isActiveAtNow(item)) {
        const agencyId = item.agencyId;
        const count = countsByAgency.get(agencyId) ?? 0;
        countsByAgency.set(agencyId, count + 1);
      }
    }
    return countsByAgency;
  });
  protected readonly activeRealtimeMessages = computed(() => {
    const countsByAgency = this.activeRealtimeMessagesByAgency();
    if (countsByAgency === undefined) {
      return undefined;
    }
    const agencyId = this.agencyFilter();
    if (agencyId !== '') {
      const count = countsByAgency.get(agencyId) ?? 0;
      return count;
    }
    return sumAgencyCounts(countsByAgency);
  });
  protected readonly staticTripTotal = computed(() => {
    const countsByAgency = this.staticTripCountsByAgency();
    if (!countsByAgency.size) return undefined;
    return [...countsByAgency.values()].reduce((total, count) => total + count, 0);
  });
  protected readonly staticActiveTripsByAgency = computed(() => {
    const timeRangesByAgency = this.staticTripTimeRangesByAgency();
    if (!timeRangesByAgency.size) return undefined;
    return activeTripCountsAt(timeRangesByAgency, this.nowDayMinute());
  });
  protected readonly activeStaticTrips = computed(() => {
    const activeByAgency = this.staticActiveTripsByAgency();
    if (activeByAgency === undefined) {
      return undefined;
    }
    const agencyId = this.agencyFilter();
    if (agencyId !== '') {
      return activeByAgency.get(agencyId) ?? 0;
    }
    return sumAgencyCounts(activeByAgency);
  });
  private readonly unlistedRealtimeByAgency = computed(() => {
    const measurement = this.selectedAgencyMeasurement();
    const counts = new Map<string, number>();
    if (measurement === undefined) {
      if (this.parseState().status !== 'complete') {
        return undefined;
      }
      for (const item of this.items()) {
        if (item.dto.goRealtimeStatus === 'not-listed') {
          const count = counts.get(item.agencyId) ?? 0;
          counts.set(item.agencyId, count + 1);
        }
      }
      return counts;
    }

    const identifiers = this.goRealtimeIdentifiers();
    const month = measurement.day.slice(0, 7);
    const day = measurement.day.slice(8);
    const time = measurement.time.replace(':', '');
    const reportedCounts = this.monthlyActivityReports().get(month)?.gtfs_rt_by_agency?.[day]?.[time];
    if (identifiers === undefined || reportedCounts === undefined) {
      return undefined;
    }
    const organisations = this.organisationsByAgencyId();
    for (const [agencyId, count] of Object.entries(reportedCounts)) {
      if (count <= 0 || agencyId === '' || agencyId === 'n_a' || agencyId === '_no_agency') {
        continue;
      }
      const sboid = organisations.get(agencyId)?.sboid;
      const isListed = sboid ? identifiers.sboids.has(sboid) : identifiers.vdvAgencyIds.has(agencyId);
      if (!isListed) {
        counts.set(agencyId, count);
      }
    }
    return counts;
  });
  protected readonly agencyActivity = computed(() => {
    const measurement = this.selectedAgencyMeasurement();
    let realtimeByAgency: ReadonlyMap<string, number> | undefined;
    let scheduledByAgency: ReadonlyMap<string, number> | undefined;
    let reportedRealtimeTotal: number | undefined;
    if (measurement === undefined) {
      realtimeByAgency = this.activeRealtimeMessagesByAgency();
      if (realtimeByAgency !== undefined) {
        scheduledByAgency = this.staticActiveTripsByAgency() ?? new Map<string, number>();
      }
    } else {
      const month = measurement.day.slice(0, 7);
      const day = measurement.day.slice(8);
      const time = measurement.time.replace(':', '');
      const report = this.monthlyActivityReports().get(month);
      reportedRealtimeTotal = report?.report_days?.[day]?.[time]?.total_active_rows_no;
      const realtimeCounts = report?.gtfs_rt_active_by_agency?.[day]?.[time];
      const scheduledCounts = report?.trips_active_by_agency?.[day]?.[time];
      if (realtimeCounts !== undefined) {
        realtimeByAgency = new Map(Object.entries(realtimeCounts));
      }
      if (scheduledCounts !== undefined) {
        scheduledByAgency = new Map(Object.entries(scheduledCounts));
      }
    }

    const goRealtimeAgencies = this.goRealtimeByAgencyId();
    const unlistedRealtimeAgencies = this.unlistedRealtimeByAgency();
    const hasCounts = realtimeByAgency !== undefined || scheduledByAgency !== undefined;
    if (!hasCounts && goRealtimeAgencies.size === 0) {
      return undefined;
    }
    const agencyIds = new Set(goRealtimeAgencies.keys());
    for (const agencyId of realtimeByAgency?.keys() ?? []) {
      agencyIds.add(agencyId);
    }
    for (const agencyId of scheduledByAgency?.keys() ?? []) {
      agencyIds.add(agencyId);
    }
    for (const agencyId of unlistedRealtimeAgencies?.keys() ?? []) {
      agencyIds.add(agencyId);
    }
    const agencies = this.agenciesById();
    const organisations = this.organisationsByAgencyId();
    const rows: AgencyActivityRow[] = [];
    let unknownAgency: AgencyActivityRow | undefined;
    let agencyMaximum = 1;
    let allAgenciesMaximum = 1;
    let totalRealtime = 0;
    let totalScheduled = 0;
    let goRealtimeWithoutMessages = 0;
    let goRealtimeWithoutEitherFeed = 0;
    for (const agencyId of agencyIds) {
      let realtime: number | undefined;
      if (realtimeByAgency !== undefined) {
        realtime = realtimeByAgency.get(agencyId) ?? 0;
      }
      let scheduled: number | undefined;
      if (scheduledByAgency !== undefined) {
        scheduled = scheduledByAgency.get(agencyId) ?? 0;
      }
      const listedAgency = goRealtimeAgencies.get(agencyId);
      const unlistedRealtimeMessages = unlistedRealtimeAgencies?.get(agencyId);
      const hasActivity = (realtime ?? 0) > 0 || (scheduled ?? 0) > 0;
      if (listedAgency === undefined && unlistedRealtimeMessages === undefined && !hasActivity) {
        continue;
      }

      let name: string | undefined;
      let linkLabel = 'Unknown operator';
      const staticAgency = agencies?.get(agencyId);
      const missingFromStaticFeed = agencyId !== '_no_agency' && agencies !== undefined && staticAgency === undefined;
      const staticAgencyWithoutRealtime = staticAgency !== undefined && realtime === 0;
      const organisation = organisations.get(agencyId);
      if (listedAgency !== undefined && realtime === 0) {
        goRealtimeWithoutMessages++;
        if (missingFromStaticFeed) {
          goRealtimeWithoutEitherFeed++;
        }
      }
      if (agencyId !== '_no_agency') {
        let agencyName = organisation?.descriptionDe;
        if (!agencyName) {
          agencyName = staticAgency?.agency_name;
        }
        if (!agencyName) {
          agencyName = listedAgency?.entry.descriptionEn;
        }
        if (!agencyName) {
          agencyName = listedAgency?.entry.abbreviationEn;
        }
        linkLabel = agencyId;
        if (agencyName) {
          name = agencyName;
          linkLabel = `(${agencyId})`;
        }
      }
      const coverage = activityCoverageRatio(realtime, scheduled);
      const row = {
        agencyId, name, linkLabel, staticAgencyWithoutRealtime, missingFromStaticFeed, realtime, scheduled, coverage,
        unlistedRealtimeMessages, sboid: organisation?.sboid
      };
      if (agencyId === '_no_agency') {
        unknownAgency = row;
      } else {
        rows.push(row);
      }
      totalRealtime += realtime ?? 0;
      totalScheduled += scheduled ?? 0;
      agencyMaximum = Math.max(agencyMaximum, realtime ?? 0, scheduled ?? 0);
    }

    rows.sort((left, right) => {
      if (left.missingFromStaticFeed !== right.missingFromStaticFeed) {
        return left.missingFromStaticFeed ? 1 : -1;
      }
      if (left.staticAgencyWithoutRealtime !== right.staticAgencyWithoutRealtime) {
        return left.staticAgencyWithoutRealtime ? 1 : -1;
      }
      const byScheduled = (right.scheduled ?? 0) - (left.scheduled ?? 0);
      if (byScheduled !== 0) {
        return byScheduled;
      }
      const leftName = left.name ?? left.linkLabel;
      const rightName = right.name ?? right.linkLabel;
      const byName = leftName.localeCompare(rightName);
      if (byName !== 0) {
        return byName;
      }
      return left.agencyId.localeCompare(right.agencyId);
    });
    if (unknownAgency !== undefined) {
      const firstSectionDivider = rows.findIndex(row => row.staticAgencyWithoutRealtime || row.missingFromStaticFeed);
      if (firstSectionDivider === -1) {
        rows.push(unknownAgency);
      } else {
        rows.splice(firstSectionDivider, 0, unknownAgency);
      }
    }
    let allAgencies: AgencyActivityRow | undefined;
    if (hasCounts && rows.length > 0) {
      let realtime: number | undefined;
      if (realtimeByAgency !== undefined) {
        realtime = totalRealtime;
      }
      if (!this.showAgencyActivityPercentage()) {
        realtime = reportedRealtimeTotal ?? realtime;
      }
      let scheduled: number | undefined;
      if (scheduledByAgency !== undefined) {
        scheduled = totalScheduled;
      }
      const coverage = activityCoverageRatio(realtime, scheduled);
      allAgencies = {
        agencyId: '', name: undefined, linkLabel: 'All operators', staticAgencyWithoutRealtime: false,
        missingFromStaticFeed: false, realtime, scheduled, coverage
      };
      allAgenciesMaximum = Math.max(1, realtime ?? 0, scheduled ?? 0);
    }
    let goRealtimeSummary: readonly GoRealtimeSummaryMetric[] | undefined;
    if (goRealtimeAgencies.size > 0) {
      const hasRealtimeCounts = realtimeByAgency !== undefined;
      const hasBothSources = hasRealtimeCounts && agencies !== undefined;
      goRealtimeSummary = [
        { id: 'total', label: 'GO-realtime operators', count: goRealtimeAgencies.size },
        {
          id: 'withoutRealtime', label: 'without GTFS-RT',
          count: hasRealtimeCounts ? goRealtimeWithoutMessages : undefined, tone: 'warning'
        },
        {
          id: 'withoutRealtimeAndStatic', label: 'without GTFS-RT / GTFS-s',
          count: hasBothSources ? goRealtimeWithoutEitherFeed : undefined, tone: 'warning'
        },
        {
          id: 'notListedInGoRealtime', label: 'Not listed in go-realtime',
          count: unlistedRealtimeAgencies?.size, tone: 'danger'
        }
      ];
    }
    return { rows, agencyMaximum, allAgencies, allAgenciesMaximum, hasCounts, goRealtimeSummary };
  });
  protected activityCountWidth(count: number | undefined, maximum: number): number {
    return Math.sqrt((count ?? 0) / maximum) * 100;
  }
  protected readonly visibleAgencyActivityRows = computed(() => {
    const activity = this.agencyActivity();
    if (activity === undefined) {
      return [];
    }
    const search = this.agencyActivitySearch().trim().toLowerCase();
    const onlyWithoutMessages = this.showGoRealtimeWithoutMessages();
    const hideFullCoverage = this.hideFullAgencyCoverage();
    if (search === '' && !onlyWithoutMessages && !hideFullCoverage) {
      return activity.rows;
    }
    const organisations = this.organisationsByAgencyId();
    const goRealtimeAgencies = this.goRealtimeByAgencyId();
    const rows = activity.rows.filter(row => {
      if (hideFullCoverage && row.coverage === 1) {
        return false;
      }
      const listedAgency = goRealtimeAgencies.get(row.agencyId)?.entry;
      if (onlyWithoutMessages && (listedAgency === undefined || row.realtime !== 0)) {
        return false;
      }
      if (search === '') {
        return true;
      }
      const abbreviation = organisations.get(row.agencyId)?.abbreviationDe ?? '';
      const agencyText = [row.name, row.linkLabel, row.agencyId, abbreviation,
        listedAgency?.descriptionEn, listedAgency?.abbreviationEn].join(' ').toLowerCase();
      return agencyText.includes(search);
    });
    return rows;
  });
  protected readonly agencyActivitySections = computed(() => {
    const activity = {
      id: 'activity', title: 'Operators with GTFS-RT messages', emphasized: true, rows: [] as AgencyActivityRow[], total: 0
    };
    const staticWithoutRealtime = {
      id: STATIC_WITHOUT_REALTIME_SECTION_ID, title: 'Operators in GTFS-static feed without GTFS-RT messages',
      emphasized: true, rows: [] as AgencyActivityRow[], total: 0
    };
    const withoutRealtimeAndStatic = {
      id: 'without-realtime-and-static', title: WITHOUT_REALTIME_AND_STATIC_LABEL,
      emphasized: true, rows: [] as AgencyActivityRow[], total: 0
    };
    const notListedInGoRealtime = {
      id: 'not-listed-in-go-realtime', title: NOT_LISTED_IN_GO_REALTIME_LABEL,
      emphasized: true, rows: [] as AgencyActivityRow[], total: 0
    };
    const missingFromStaticFeed = {
      id: 'missing-from-static-feed', title: 'Operators absent from the loaded GTFS-static feed',
      emphasized: false, rows: [] as AgencyActivityRow[], total: 0
    };
    const goRealtimeAgencies = this.goRealtimeByAgencyId();
    const visibleAgencyIds = new Set(this.visibleAgencyActivityRows().map(row => row.agencyId));
    for (const row of this.agencyActivity()?.rows ?? []) {
      let section = activity;
      if (row.unlistedRealtimeMessages !== undefined) {
        section = notListedInGoRealtime;
      } else if (row.missingFromStaticFeed) {
        if (row.realtime === 0 && goRealtimeAgencies.has(row.agencyId)) {
          section = withoutRealtimeAndStatic;
        } else {
          section = missingFromStaticFeed;
        }
      } else if (row.staticAgencyWithoutRealtime) {
        section = staticWithoutRealtime;
      }
      section.total++;
      if (visibleAgencyIds.has(row.agencyId)) {
        section.rows.push(row);
      }
    }
    if (activity.rows.some(row => row.realtime === undefined || row.realtime <= 0)) {
      activity.title = '';
    }
    const sections = [activity, staticWithoutRealtime, withoutRealtimeAndStatic, notListedInGoRealtime, missingFromStaticFeed];
    return sections.filter(section => section.rows.length > 0);
  });
  protected readonly lastRealtimeOccurrenceByAgency = computed(() => {
    const occurrences = new Map<string, { day: string; daysAgo: number }>();
    const measurement = this.selectedAgencyMeasurement();
    const snapshot = measurement ?? this.roundedFeedTime();
    if (snapshot === undefined) {
      return occurrences;
    }

    const snapshotTime = snapshot.time.replace(':', '');
    const snapshotDay = Date.parse(`${snapshot.day}T00:00:00Z`);
    for (const [month, report] of this.monthlyActivityReports()) {
      for (const [dayOfMonth, snapshots] of Object.entries(report.gtfs_rt_by_agency ?? {})) {
        const day = `${month}-${dayOfMonth}`;
        if (day > snapshot.day) {
          continue;
        }
        const dayTimestamp = Date.parse(`${day}T00:00:00Z`);
        const daysAgo = (snapshotDay - dayTimestamp) / 86_400_000;
        for (const [time, counts] of Object.entries(snapshots)) {
          if (day === snapshot.day && time > snapshotTime) {
            continue;
          }
          for (const [agencyId, count] of Object.entries(counts)) {
            if (count <= 0) {
              continue;
            }
            const previous = occurrences.get(agencyId);
            if (previous === undefined || previous.day < day) {
              occurrences.set(agencyId, { day, daysAgo });
            }
          }
        }
      }
    }

    if (measurement === undefined) {
      for (const item of this.items()) {
        occurrences.set(item.agencyId, { day: snapshot.day, daysAgo: 0 });
      }
    }
    return occurrences;
  });
  protected readonly staticTripFiltered = computed(() => {
    const total = this.staticTripTotal();
    if (total === undefined) return undefined;
    const selectedAgency = this.agencyFilter();
    if (this.activeTripsOnly()) {
      return this.activeStaticTrips();
    }
    return selectedAgency ? this.staticTripCountsByAgency().get(selectedAgency) ?? 0 : total;
  });
  protected readonly staticSelectionLabel = computed(() => {
    const agencyId = this.agencyFilter();
    const agencyName = agencyId
      ? this.timelineItems().find((item) => item.agencyId === agencyId)?.agencyName
        ?? this.organisationsByAgencyId().get(agencyId)?.abbreviationDe
        ?? this.agenciesById()?.get(agencyId)?.agency_name ?? agencyId
      : 'All agencies';
    return this.activeTripsOnly() ? `${agencyName} · active` : agencyName;
  });
  protected readonly errorItems = computed(() => this.timelineStatus() !== 'ready' ? [] : this.items().filter((item) =>
    item.dto.timeline === undefined || item.dto.timelineError !== undefined
    || item.dto.goRealtimeStatus === 'not-listed'));
  protected readonly viewItems = computed(() =>
    this.activeView() === 'errors' ? this.errorItems() : this.timelineItems());
  protected readonly canGroupByRouteShortName = computed(() => {
    const agency = this.agencyFilter();
    return this.timelineStatus() === 'ready' && Boolean(agency) && this.timelineItems().some((item) =>
      item.agencyId === agency && item.dto.agency !== undefined && item.dto.route !== undefined);
  });
  protected readonly canShowStaticOnlyTrips = computed(() =>
    this.timelineStatus() === 'ready' && Boolean(this.agencyFilter()));

  private readonly agencyMessageCounts = computed(() => {
    const applyTripFilters = this.activeView() !== 'operators';
    const searchTerm = this.searchTerm();
    const routeType = this.routeTypeFilter();
    const relationship = this.relationshipFilter();
    const counts = new Map<string, number>();
    for (const item of this.items()) {
      if (applyTripFilters) {
        if (!item.matches(searchTerm)
          || (this.activeTripsOnly() && !this.isActiveAtNow(item))
          || (routeType && this.routeTypeKey(item) !== routeType)
          || (relationship && item.relationship !== relationship)) {
          continue;
        }
      }
      const count = counts.get(item.agencyId) ?? 0;
      counts.set(item.agencyId, count + 1);
    }
    return counts;
  });
  protected readonly agencyChoices = computed(() => {
    const agencies = this.goRealtimeAgencies();
    const messageCounts = this.agencyMessageCounts();
    const rowsByAgencyId = new Map<string, number>();
    for (const agency of agencies) {
      const rows = rowsByAgencyId.get(agency.agencyId) ?? 0;
      rowsByAgencyId.set(agency.agencyId, rows + 1);
    }
    const options = agencies.map<AgencyOption>(({ agencyId, entry }, index) => {
      const shortName = entry.abbreviationEn || entry.descriptionEn;
      let name = agencyId;
      if (shortName !== '') {
        name = `${shortName} (${agencyId})`;
        if (entry.descriptionEn !== '' && entry.descriptionEn !== shortName) {
          name = `${name} · ${entry.descriptionEn}`;
        }
      }
      const rowCount = rowsByAgencyId.get(agencyId) ?? 0;
      if (rowCount > 1 && entry.source !== '') {
        name = `${name} · ${entry.source}`;
      }
      const count = messageCounts.get(agencyId) ?? 0;
      return { key: String(index), agencyId, sboid: entry.sboid, name, count };
    });
    options.sort((left, right) => left.name.localeCompare(right.name));
    const allAgencies: AgencyOption = { key: '', agencyId: '', sboid: '', name: 'All agencies', count: rowsByAgencyId.size };
    const noAgency: AgencyOption = {
      key: '_no_agency', agencyId: '_no_agency', sboid: '', name: 'No agency', count: messageCounts.get('_no_agency') ?? 0
    };
    const choices = [allAgencies, noAgency].concat(options);
    return choices;
  });
  protected readonly selectedAgencyOption = computed(() => {
    const agencyId = this.agencyFilter();
    const selectedKey = this.selectedAgencyOptionKey();
    const options = this.agencyChoices();
    const selected = options.find(agency => agency.agencyId === agencyId && agency.key === selectedKey);
    if (selected !== undefined) {
      return selected;
    }
    const firstForAgency = options.find(agency => agency.agencyId === agencyId);
    return firstForAgency;
  });
  protected readonly matchingAgencyOptions = computed(() => {
    const search = this.agencySearch().trim().toLowerCase();
    let options = this.agencyChoices();
    if (this.hideLowCountAgencies()) {
      options = options.filter(agency => {
        if (agency.agencyId === '' || agency.agencyId === '_no_agency') {
          return true;
        }
        return agency.count >= this.minimumAgencyMessages;
      });
    }
    if (search === '') {
      return options;
    }
    return options.filter(agency => {
      if (agency.agencyId.toLowerCase().includes(search)) {
        return true;
      }
      if (agency.sboid.toLowerCase().includes(search)) {
        return true;
      }
      return agency.name.toLowerCase().includes(search);
    });
  });
  protected readonly activeAgencyOptionIndex = computed(() => {
    const activeKey = this.activeAgencyOptionKey();
    const index = this.matchingAgencyOptions().findIndex(agency => agency.key === activeKey);
    return index;
  });

  protected readonly relationshipOptions = computed(() => {
    const agency = this.agencyFilter();
    const routeType = this.routeTypeFilter();
    const counts = new Map<string, number>();
    for (const item of this.viewItems()) {
      if (!item.matches(this.searchTerm())
        || (this.activeTripsOnly() && !this.isActiveAtNow(item))
        || (agency && item.agencyId !== agency)
        || (routeType && this.routeTypeKey(item) !== routeType)) continue;
      counts.set(item.relationship, (counts.get(item.relationship) ?? 0) + 1);
    }
    return [...counts].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
  });

  protected readonly routeTypeOptions = computed(() => {
    const agency = this.agencyFilter();
    const relationship = this.relationshipFilter();
    const options = new Map<string, { id: string; name: string; count: number }>();
    for (const item of this.timelineItems()) {
      if (!item.matches(this.searchTerm())
        || (this.activeTripsOnly() && !this.isActiveAtNow(item))
        || (agency && item.agencyId !== agency)
        || (relationship && item.relationship !== relationship)) continue;
      const routeType = item.dto.route?.route_type;
      const id = routeType === undefined ? '_no_route_type' : String(routeType);
      const current = options.get(id);
      options.set(id, {
        id,
        name: routeType === undefined ? '_no_route_type' : extendedRouteTypeLabel(routeType),
        count: (current?.count ?? 0) + 1
      });
    }
    return [...options.values()].sort((left, right) => {
      if (left.id === '_no_route_type') return -1;
      if (right.id === '_no_route_type') return 1;
      return Number(left.id) - Number(right.id);
    });
  });

  protected readonly filteredItems = computed(() => {
    // Resolve URL filters before exposing a selection or highlighting map edges.
    if (this.parseState().status !== 'complete'
      || (this.activeTripsOnly() && this.timelineStatus() !== 'ready')) return [];
    const agency = this.agencyFilter();
    const routeType = this.routeTypeFilter();
    const relationship = this.relationshipFilter();
    return this.viewItems().filter((item) => item.matches(this.searchTerm())
      && (!agency || item.agencyId === agency)
      && (!routeType || this.routeTypeKey(item) === routeType)
      && (!relationship || item.relationship === relationship)
      && (!this.activeTripsOnly() || this.isActiveAtNow(item)));
  });
  protected readonly filteredRealtimeCount = computed(() =>
    this.filteredItems().filter((item) => !item.isStaticOnly).length);
  protected readonly filteredShapeEdgeIds = computed(() => resultShapeEdgeIds(
    this.filteredItems().map(item => item.tripId), this.shapesGraphMappings()
  ));
  protected readonly selectedAgencyEdgeIds = computed<readonly number[] | undefined>(() => {
    if (this.parseState().status !== 'complete') return [];
    const agencyId = this.agencyFilter();
    if (!agencyId || agencyId === '_no_agency') return undefined;
    const trips = this.scheduledTripsByAgency().get(agencyId) ?? [];
    return resultShapeEdgeIds(trips.map(trip => trip.trip_id), this.shapesGraphMappings());
  });
  protected readonly staticShapeEdgeIds = computed<readonly number[] | undefined>(() => {
    if (this.parseState().status !== 'complete') {
      return [];
    }
    if (!this.activeTripsOnly()) {
      return this.selectedAgencyEdgeIds();
    }

    const tripsByAgency = this.scheduledTripsByAgency();
    const agencyId = this.agencyFilter();
    let tripGroups: Iterable<readonly GtfsDayTripTimelineRow[]>;
    if (!agencyId || agencyId === '_no_agency') {
      tripGroups = tripsByAgency.values();
    } else {
      tripGroups = [tripsByAgency.get(agencyId) ?? []];
    }
    const now = this.nowDayMinute();
    const activeTripIds = new Set<string>();
    for (const trips of tripGroups) {
      for (const trip of trips) {
        if (trip.departure_day_minutes <= now && now <= trip.arrival_day_minutes) {
          activeTripIds.add(trip.trip_id);
        }
      }
    }
    return resultShapeEdgeIds(activeTripIds, this.shapesGraphMappings());
  });
  protected readonly selectedAgencyCode = computed(() => {
    const agencyId = this.agencyFilter();
    if (!agencyId || agencyId === '_no_agency') return undefined;
    return this.organisationsByAgencyId().get(agencyId)?.abbreviationDe.trim()
      || this.items().find(item => item.agencyId === agencyId)?.dto.businessOrganisation?.abbreviationDe.trim()
      || agencyId;
  });

  protected readonly selected = computed<TripUpdate | undefined>(() => {
    const items = this.filteredItems();
    return items.find((item) => item.id === this.selectedId()) ?? items[0];
  });
  protected readonly selectedPositionMinute = computed(() => {
    const item = this.selected();
    const feedDay = this.metadata()?.feedDay;
    return item && !item.cancelled && feedDay
      ? swissDayMinute(this.browserNow() / 1_000, feedDay) : undefined;
  });
  protected readonly selectedStaticTripState = computed<StaticTripState>(() => {
    const item = this.selected();
    const gtfsDay = this.metadata()?.feedVersion;
    const state = this.staticTripState();
    return item && gtfsDay && state.key === `${gtfsDay}|${item.tripId}` ? state : { status: 'idle' };
  });
  protected readonly selectedStaticTrip = computed(() => this.selectedStaticTripState().detail?.result.trip);
  protected readonly serviceCalendarCollapsed = signal(false);
  protected readonly serviceCalendarMonths = computed(() => {
    const calendar = this.selectedStaticTripState().detail?.result.calendar;
    if (!calendar) return [];
    return buildServiceCalendarMonths(calendar, this.selected()?.dto.trip.startDate);
  });
  protected readonly serviceCalendarActiveDays = computed(() =>
    this.serviceCalendarMonths().reduce((total, month) =>
      total + month.days.filter((day) => day.active).length, 0));
  protected readonly stopTableRows = computed<readonly StopTableRow[]>(() => {
    const item = this.selected();
    const trip = this.selectedStaticTrip();
    const metadata = this.metadata();
    if (!item) return [];
    if (!trip || !metadata) return item.stops.map((stop, index) =>
      realtimeStopRow(stop, index, metadata?.feedDay, this.stopsById().get(stop.stopId)));

    const unmatchedRealtime = new Set(item.stops);
    const staticRows = parseStaticStopTimes(trip.stop_times_s).map((stop, index): StopTableRow => {
      const realtime = findBestStopMatch(stop.stopId, index, unmatchedRealtime);
      if (realtime) unmatchedRealtime.delete(realtime);
      const arrivalDelay = eventDelay(
        realtime?.dto.arrival, stop.arrival, item.dto.trip.startDate, metadata.feedDay);
      const departureDelay = eventDelay(
        realtime?.dto.departure, stop.departure, item.dto.trip.startDate, metadata.feedDay);
      const location = this.stopsById().get(stop.stopId);
      return {
        key: `static:${index}:${stop.stopId}`,
        sequence: index + 1,
        name: this.stopsById().get(stop.stopId)?.stop_name,
        stopId: stop.stopId,
        relationship: realtime?.relationship ?? 'NO_DATA',
        arrival: stop.arrival,
        departure: stop.departure,
        delay: departureDelay ?? arrivalDelay,
        isSkipped: realtime?.isSkipped ?? false,
        progressMinute: stopProgressMinute(realtime, stop.departure, stop.arrival,
          item.dto.trip.startDate, metadata.feedDay),
        arrivalMinute: effectiveStopMinute(realtime?.dto.arrival, stop.arrival,
          item.dto.trip.startDate, metadata.feedDay),
        departureMinute: effectiveStopMinute(realtime?.dto.departure, stop.departure,
          item.dto.trip.startDate, metadata.feedDay),
        longitude: location?.stop_lon,
        latitude: location?.stop_lat
      };
    });
    const unmatchedRows = [...unmatchedRealtime].map((stop, index) =>
      realtimeStopRow(stop, staticRows.length + index, metadata.feedDay, this.stopsById().get(stop.stopId)));
    return [...staticRows, ...unmatchedRows];
  });
  protected readonly stopProgress = computed(() => {
    const item = this.selected();
    const rows = this.stopTableRows();
    if (!item || !this.isActiveAtNow(item)) return undefined;
    const now = this.nowDayMinute();
    const nextIndex = rows.findIndex((row) => row.progressMinute !== undefined && row.progressMinute >= now);
    return nextIndex < 0 ? undefined : {
      nextIndex,
      passedIndexes: new Set(rows.flatMap((row, index) =>
        row.progressMinute !== undefined && row.progressMinute < now ? [index] : []))
    };
  });
  protected readonly selectedMapUrl = computed(() => {
    const position = this.selectedPosition();
    if (!position?.coordinates || position.tripId !== this.selected()?.tripId
      || position.minute !== this.selectedPositionMinute()) return undefined;
    return trafimageMapUrl(position.coordinates);
  });

  protected readonly ojpSearchUrl = computed(() => {
    const item = this.selected();
    if (!item) return undefined;

    const metadata = this.metadata();
    const staticState = this.staticTripState();
    const staticTrip = staticState.key === `${metadata?.feedVersion}|${item.tripId}`
      ? staticState.detail?.result.trip : undefined;
    const staticStops = staticTrip ? parseStaticStopTimes(staticTrip.stop_times_s) : [];
    const from = ojpSearchStopId(staticStops[0]?.stopId || item.stops[0]?.stopId);
    const to = ojpSearchStopId(staticStops.at(-1)?.stopId || item.stops.at(-1)?.stopId);
    if (!from || !to || from === to) return undefined;

    const startDate = item.dto.trip.startDate;
    const serviceDay = startDate && /^\d{8}$/.test(startDate)
      ? `${startDate.slice(0, 4)}-${startDate.slice(4, 6)}-${startDate.slice(6, 8)}`
      : metadata?.feedDay;
    const departure = staticTrip?.departure_time || staticStops[0]?.departure || item.dto.trip.startTime;
    const realtimeDeparture = item.stops[0]?.dto.departure?.time ?? item.stops[0]?.dto.arrival?.time;
    const scheduledDateTime = serviceDay && departure
      ? scheduledSearchDateTime(serviceDay, departure) : undefined;
    const dateTime = scheduledDateTime
      ?? (realtimeDeparture !== undefined ? swissSearchDateTime(realtimeDeparture) : undefined);
    if (!dateTime) return undefined;

    const url = new URL('https://opentdatach.github.io/ojp-demo-app/search');
    url.searchParams.set('from', from);
    url.searchParams.set('to', to);
    url.searchParams.set('day', dateTime.day);
    url.searchParams.set('time', dateTime.time);
    url.searchParams.set('do_search', 'yes');
    return url.toString();
  });

  protected readonly timeline = computed(() => {
    const ready = this.timelineStatus() === 'ready';
    const items = this.filteredItems();
    const start = TIMELINE_START_MINUTES;
    const end = TIMELINE_END_MINUTES;
    const width = Math.max(0, (end - start) / TIMELINE_CELL_MINUTES * TIMELINE_CELL_WIDTH);
    const cells = Array.from({ length: Math.max(0, (end - start) / TIMELINE_CELL_MINUTES) }, (_, index) => {
      const minute = start + index * TIMELINE_CELL_MINUTES;
      const major = minute % 15 === 0;
      return { minute, left: index * TIMELINE_CELL_WIDTH, label: major ? this.dayMinuteLabel(minute) : '', major };
    });
    const rows = items.map((item, index) => {
        const departure = item.departureDayMinutes;
        const arrival = item.arrivalDayMinutes;
        const blockVisible = ready && departure !== undefined && arrival !== undefined
          && arrival > start && departure < end;
        const from = blockVisible ? Math.max(start, departure) : start;
        const to = blockVisible ? Math.min(end, arrival!) : start;
        return {
          item,
          index: index + 1,
          left: (from - start) / TIMELINE_CELL_MINUTES * TIMELINE_CELL_WIDTH,
          width: blockVisible ? Math.max(3, (to - from) / TIMELINE_CELL_MINUTES * TIMELINE_CELL_WIDTH) : 0,
          blockVisible
        };
      });
    return { start, end, width, cells, rows };
  });

  protected readonly timelineGroups = computed(() => {
    const groups = new Map<string, TimelineRow[]>();
    for (const row of this.timeline().rows) {
      const name = row.item.dto.route?.route_short_name
        ? this.routeLabel(row.item) : '_no_route_short_name';
      const rows = groups.get(name) ?? [];
      groups.set(name, [...rows, row]);
    }
    const sorted = [...groups].map(([name, rows]) => ({ name, rows }))
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }));
    let index = 0;
    return sorted.map((group) => ({
      ...group,
      rows: group.rows.map((row) => ({ ...row, index: ++index }))
    }));
  });

  protected readonly timelineNowLeft = computed(() => {
    const timeline = this.timeline();
    const minute = this.nowDayMinute();
    if (timeline.end <= timeline.start) return undefined;
    if (minute < timeline.start || minute > timeline.end) return undefined;
    return (minute - timeline.start) / TIMELINE_CELL_MINUTES * TIMELINE_CELL_WIDTH;
  });

  public constructor() {
    const clock = window.setInterval(() => {
      const now = Date.now();
      this.browserNow.set(now);
    }, 1_000);
    this.destroyRef.onDestroy(() => window.clearInterval(clock));
    this.destroyRef.onDestroy(() => window.clearTimeout(this.filterResetTimer));
    this.destroyRef.onDestroy(() => this.monthlyReportController?.abort());
    const navigation = this.location.subscribe(() => this.restoreView());
    this.destroyRef.onDestroy(() => navigation.unsubscribe());
    const repositionAgencyPicker = () => this.repositionOpenAgencyPicker();
    window.addEventListener('resize', repositionAgencyPicker);
    window.addEventListener('scroll', repositionAgencyPicker, true);
    this.destroyRef.onDestroy(() => {
      window.removeEventListener('resize', repositionAgencyPicker);
      window.removeEventListener('scroll', repositionAgencyPicker, true);
    });
    afterRenderEffect({
      mixedReadWrite: () => {
        this.matchingAgencyOptions();
        const index = this.activeAgencyOptionIndex();
        const picker = this.agencyPicker()?.nativeElement;
        if (picker?.matches(':popover-open')) {
          this.revealActiveAgencyOption(index);
        }
      }
    });
    afterRenderEffect({
      mixedReadWrite: () => {
        if (this.agencyFilter() === '') {
          return;
        }
        this.agencyActivitySections();
        const list = this.agencyActivityList()?.nativeElement;
        if (list !== undefined) {
          this.revealSelectedAgencyActivityRow(list);
        }
      }
    });
    effect(() => {
      const item = this.selected();
      const gtfsDay = this.metadata()?.feedVersion;
      if (!item || !gtfsDay || item.tripId === '—'
        || (!item.dto.staticTripAvailable && this.activeView() !== 'errors')) {
        this.staticTripState.set({ status: 'idle' });
        return;
      }
      void this.loadSelectedStaticTrip(gtfsDay, item.tripId);
    });
    effect(() => {
      const months = this.serviceCalendarMonths();
      const selectedStartDate = this.selected()?.dto.trip.startDate;
      if (!months.length) return;
      const targetMonth = selectedStartDate && /^\d{8}$/.test(selectedStartDate)
        ? `${selectedStartDate.slice(0, 4)}-${selectedStartDate.slice(4, 6)}`
        : months[0].key;
      window.requestAnimationFrame(() => {
        const scroller = this.serviceCalendarScroll()?.nativeElement;
        const card = Array.from(scroller?.querySelectorAll<HTMLElement>('[data-month]') ?? [])
          .find((element) => element.dataset['month'] === targetMonth);
        if (scroller && card) {
          scroller.scrollLeft += card.getBoundingClientRect().left - scroller.getBoundingClientRect().left;
        }
      });
    });
    effect((onCleanup) => {
      const scroller = this.stopTimesScroll()?.nativeElement;
      const nextIndex = this.stopProgress()?.nextIndex;
      const selectedId = this.selected()?.id;
      if (!scroller || nextIndex === undefined || !selectedId) return;
      const frame = window.requestAnimationFrame(() => {
        const row = scroller.querySelector<HTMLElement>('tr.stop-current');
        if (!row) return;
        const offset = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
        scroller.scrollTop += offset - scroller.clientHeight / 3;
      });
      onCleanup(() => window.cancelAnimationFrame(frame));
    });
    this.parseFeed();
  }

  protected parseFeed(): void {
    this.feedSubscription?.unsubscribe();
    this.monthlyReportController?.abort();
    this.monthlyReportController = undefined;
    this.monthlyActivityReports.set(new Map());
    this.selectedAgencyMeasurement.set(undefined);
    this.items.set([]); this.selectedId.set(undefined); this.metadata.set(undefined);
    this.timelineStatus.set('loading'); this.timelineError.set(undefined);
    this.staticTripCountsByAgency.set(new Map());
    this.staticTripTimeRangesByAgency.set(new Map());
    this.staticOnlyTripsByAgency.set(new Map());
    this.staticOnlyRoutesByRowid.set(new Map());
    this.stopsById.set(new Map()); this.stopsLookupError.set(undefined);
    this.agenciesById.set(undefined);
    this.organisationsByAgencyId.set(new Map());
    this.goRealtimeAgencies.set([]);
    this.goRealtimeIdentifiers.set(undefined);
    this.selectedAgencyOptionKey.set(undefined);
    this.shapesGraphMappings.set(undefined);
    this.scheduledTripsByAgency.set(new Map());
    this.shapesGraphStatus.set('loading'); this.shapesGraphError.set(undefined);
    this.staticTripState.set({ status: 'idle' });
    if (this.feedSource.error) {
      this.parseState.set({ ...emptyParseState('error'), message: this.feedSource.error });
      return;
    }
    this.startedAt = performance.now();
    this.parseState.set(emptyParseState('loading'));
    this.feedSubscription = this.stream.streamTripUpdates(this.feedSource).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (event) => {
        if (event.type === 'initial-lookups-ready') {
          const controller = new AbortController();
          this.monthlyReportController = controller;
          this.monthlyReports.loadRecentReports(controller.signal, (month, report) => {
            this.monthlyActivityReports.update(reports => {
              const updatedReports = new Map(reports);
              updatedReports.set(month, report);
              return updatedReports;
            });
          });
        }
        if (event.type === 'agency-lookup') {
          this.agenciesById.set(event.agenciesById);
          this.organisationsByAgencyId.set(event.organisationsByAgencyId);
          this.goRealtimeAgencies.set(event.goRealtimeAgencies);
          this.goRealtimeIdentifiers.set(event.goRealtimeIdentifiers);
        }
        if (event.type === 'metadata') {
          this.metadata.set(event.metadata);
          const snapshotTime = this.feedSource.snapshotTime;
          const params = new URLSearchParams(this.query());
          if (snapshotTime !== undefined && !params.has('time')) {
            this.setQueryParam('time', snapshotTime);
            this.syncNowTimeFromUrl();
          } else {
            this.positionTimelineAtNow();
          }
        }
        if (event.type === 'trip-updates') {
          this.items.update((items) => [...items, ...event.updates]);
          this.parseState.set({ ...emptyParseState('loading'), processed: event.processed });
        }
        if (event.type === 'trip-timelines') {
          const updates = new Map(event.updates.map((update) => [update.entityId, update]));
          this.items.update((items) => items.map((item) => {
            const update = updates.get(item.id);
            return update ? new TripUpdate({ ...item.dto, ...update }) : item;
          }));
          this.timelineStatus.set('ready');
        }
        if (event.type === 'static-agency-trip-counts') {
          this.staticTripCountsByAgency.set(event.countsByAgency);
          this.staticTripTimeRangesByAgency.set(event.timeRangesByAgency);
        }
        if (event.type === 'static-only-trips') {
          this.staticOnlyRoutesByRowid.set(event.routesByRowid);
          this.staticOnlyTripsByAgency.set(event.tripsByAgency);
        }
        if (event.type === 'trip-timelines-error') {
          this.timelineError.set(event.message);
          this.timelineStatus.set('error');
        }
        if (event.type === 'complete') {
          this.resolveUrlAgency();
          this.parseState.set({ ...emptyParseState('complete'), count: event.count, elapsedMs: performance.now() - this.startedAt });
        }
        if (event.type === 'stops-lookup') {
          this.stopsById.set(event.stopsById);
        }
        if (event.type === 'stops-error') this.stopsLookupError.set(event.message);
        if (event.type === 'shapes-graph') {
          this.shapesGraphMappings.set(event.mappings);
          this.scheduledTripsByAgency.set(event.tripsByAgency);
          this.shapesGraphStatus.set('ready');
        }
        if (event.type === 'shapes-graph-error') {
          this.shapesGraphError.set(event.message);
          this.shapesGraphStatus.set('error');
        }
      },
      error: (error: Error) => this.parseState.set({ ...emptyParseState('error'), message: error.message })
    });
  }

  protected select(item: TripUpdate): void {
    window.clearTimeout(this.filterResetTimer);
    this.selectedId.set(item.id);
    if (this.activeView() === 'map') this.mapTripFocusRequest.update(value => value + 1);
  }
  protected openView(event: MouseEvent, view: 'operators' | 'timeline' | 'map', item?: TripUpdate): void {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    if (item) {
      this.select(item);
    }
    this.selectView(view, Boolean(item));
  }
  protected operatorHref(agencyId: string): string {
    const params = new URLSearchParams(this.query());
    if (agencyId === '') {
      params.delete('agency');
      params.delete('show_static');
    } else {
      params.set('agency', agencyId);
    }
    const query = params.toString();
    let path = TRIP_VIEW_PATHS.operators;
    if (query !== '') {
      path = `${path}?${query}`;
    }
    const href = this.location.prepareExternalUrl(path);
    return href;
  }
  protected filterAgencyActivity(query: string): void {
    this.agencyActivitySearch.set(query);
    this.agencyActivityList()?.nativeElement.scrollTo({ top: 0 });
  }
  private revealSelectedAgencyActivityRow(list: HTMLDivElement): void {
    const row = list.querySelector<HTMLElement>('.agency-activity-row[aria-current="true"]');
    if (row === null) {
      return;
    }
    let scroller: HTMLElement | null = list;
    if (window.getComputedStyle(list).overflowY !== 'auto') {
      scroller = list.closest<HTMLElement>('.operators-pane');
    }
    if (scroller === null) {
      return;
    }

    const rowBounds = row.getBoundingClientRect();
    const viewport = scroller.getBoundingClientRect();
    const section = row.closest('[id^="agency-activity-section-"]');
    const heading = section?.querySelector('.agency-activity-heading');
    const headingHeight = heading?.getBoundingClientRect().height ?? 0;
    if (rowBounds.top >= viewport.top + headingHeight && rowBounds.bottom <= viewport.bottom) {
      return;
    }

    const offset = rowBounds.top - viewport.top - (viewport.height - rowBounds.height) / 2;
    scroller.scrollTo({ top: scroller.scrollTop + offset });
  }
  protected scrollToGoRealtimeSection(metric: GoRealtimeSummaryMetric['id']): void {
    const goRealtimeAgencies = this.goRealtimeByAgencyId();
    const matches = (row: AgencyActivityRow): boolean => {
      if (metric === 'notListedInGoRealtime') {
        return row.unlistedRealtimeMessages !== undefined;
      }
      if (!goRealtimeAgencies.has(row.agencyId)) {
        return false;
      }
      if (metric === 'total') {
        return true;
      }
      if (row.realtime !== 0) {
        return false;
      }
      if (metric === 'withoutRealtimeAndStatic') {
        return row.missingFromStaticFeed;
      }
      return true;
    };

    const preferStaticSection = metric === 'withoutRealtime'
      && this.agencyActivity()?.rows.some(row => row.staticAgencyWithoutRealtime && row.unlistedRealtimeMessages === undefined);
    const findSection = () => {
      const sections = this.agencyActivitySections();
      if (preferStaticSection) {
        return sections.find(candidate => candidate.id === STATIC_WITHOUT_REALTIME_SECTION_ID);
      }
      return sections.find(candidate => candidate.rows.some(matches));
    };

    let section = findSection();
    if (section === undefined) {
      this.agencyActivitySearch.set('');
      this.showGoRealtimeWithoutMessages.set(false);
      this.hideFullAgencyCoverage.set(false);
      section = findSection();
    }
    if (section !== undefined) {
      const sectionId = `agency-activity-section-${section.id}`;
      window.requestAnimationFrame(() => {
        const list = this.agencyActivityList()?.nativeElement;
        const element = document.getElementById(sectionId);
        if (element === null) {
          return;
        }
        element.focus({ preventScroll: true });
        if (list !== undefined && list.scrollHeight > list.clientHeight) {
          const offset = element.getBoundingClientRect().top - list.getBoundingClientRect().top;
          list.scrollTo({ top: list.scrollTop + offset });
        } else {
          element.scrollIntoView({ block: 'start' });
        }
      });
    }
  }
  protected clearActivityAgencySelection(rowLink: HTMLAnchorElement): void {
    this.applyAgencyFilter('');
    rowLink.focus({ preventScroll: true });
  }
  protected openOperator(event: MouseEvent, agencyId: string): void {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
      return;
    }
    event.preventDefault();
    this.applyAgencyFilter(agencyId);
  }
  protected openSnapshot(snapshot: string | undefined): void {
    if (snapshot === undefined) {
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set('gtfs-rt-snapshot', snapshot);
    url.searchParams.set('time', snapshot.slice(-4));
    window.location.assign(url.href);
  }
  protected selectView(view: TripView, focusTrip = false): void {
    const previous = this.activeView();
    if (view === previous) {
      return;
    }
    this.location.go(TRIP_VIEW_PATHS[view], this.query(), { tripView: view });
    this.setView(view, focusTrip);
    if (previous !== 'errors' && view !== 'errors') return;

    this.pendingAgency = undefined;
    this.agencyFilter.set('');
    this.unmatchedAgency.set(undefined);
    this.showStaticOnlyTrips.set(false);
    this.routeTypeFilter.set('');
    this.groupByRouteShortName.set(false);
    this.expandedRouteShortNames.set(new Set());
    for (const param of ['show_static', 'agency', 'route_type']) this.setQueryParam(param, '');
    if (!focusTrip) this.selectedId.set(this.filteredItems()[0]?.id);
  }
  private setView(view: TripView, focusTrip = false): void {
    window.clearTimeout(this.filterResetTimer);
    this.mapTripFocusRequest.set(focusTrip ? 1 : 0);
    this.selectedPosition.set(undefined);
    this.activeView.set(view);
    if (view === 'timeline') {
      this.positionTimelineAtNow();
    }
  }
  private viewFromLocation(restoreHistory = false): TripView {
    const path = this.location.path().split('?')[0];
    if (path === TRIP_VIEW_PATHS.operators) {
      return 'operators';
    }
    if (path === TRIP_VIEW_PATHS.timeline) {
      return 'timeline';
    }
    if (path === TRIP_VIEW_PATHS.map) {
      return 'map';
    }
    if (restoreHistory) {
      if (window.history.state?.tripView === 'errors') {
        return 'errors';
      }
    }
    return 'operators';
  }
  private restoreView(): void {
    this.setView(this.viewFromLocation(true));
    const search = window.location.search;
    if (search === this.query()) return;

    const params = new URLSearchParams(search);
    const previousParams = new URLSearchParams(this.query());
    const previousAgency = previousParams.get('agency');
    const agency = params.get('agency');
    this.query.set(search);
    if (params.get('time') !== previousParams.get('time')) {
      this.selectedAgencyMeasurement.set(undefined);
      this.syncNowTimeFromUrl();
    }
    this.searchTerm.set(params.get('q') ?? '');
    this.routeTypeFilter.set(routeTypeFromQuery(params.get('route_type')));
    this.relationshipFilter.set(statusFromQuery(params.get('status')));
    this.activeTripsPreference.set(booleanFromQuery(params.get('active'), true));
    this.showStaticOnlyTrips.set(booleanFromQuery(params.get('show_static')));
    if (agency !== previousAgency) {
      this.agencyFilter.set('');
      this.unmatchedAgency.set(undefined);
      this.groupByRouteShortName.set(false);
      this.expandedRouteShortNames.set(new Set());
      this.pendingAgency = agency?.trim() || undefined;
      if (this.parseState().status === 'complete') this.resolveUrlAgency();
    }
  }
  protected trackById(_index: number, item: TripUpdate): string { return item.id; }
  protected resetNowTime(): void {
    this.selectedAgencyMeasurement.set(undefined);
    this.setQueryParam('time', '');
    this.syncNowTimeFromUrl();
  }
  private readNowTime(timestamp: number): string {
    const time = this.timeOverride();
    if (time !== undefined) {
      return time;
    }
    return localTimeLabel(timestamp);
  }
  private syncNowTimeFromUrl(): void {
    const now = Date.now();
    this.browserNow.set(now);
    this.setNowTime(this.readNowTime(now));
  }
  private setNowTime(value: string): void {
    this.nowTime.set(value);
    this.nowTimeDraft.set(value);
    this.nowTimeInvalid.set(false);
    this.positionTimelineAtNow();
  }
  protected updateNowTimeDraft(event: Event): void {
    this.nowTimeDraft.set((event.target as HTMLInputElement).value);
    this.nowTimeInvalid.set(false);
  }
  protected commitNowTime(event: Event): void {
    event.preventDefault();
    const value = normalizeNowTime(this.nowTimeDraft());
    if (value === undefined) {
      this.nowTimeInvalid.set(true);
      return;
    }
    this.selectedAgencyMeasurement.set(undefined);
    this.setQueryParam('time', value.replace(':', ''));
    this.setNowTime(value);
  }
  protected adjustNowTime(deltaMinutes: number): void {
    const minutes = (this.nowDayMinute() + deltaMinutes + 1_440) % 1_440;
    const hoursLabel = Math.floor(minutes / 60).toString().padStart(2, '0');
    const minutesLabel = (minutes % 60).toString().padStart(2, '0');
    const value = `${hoursLabel}:${minutesLabel}`;
    this.selectedAgencyMeasurement.set(undefined);
    this.setQueryParam('time', hoursLabel + minutesLabel);
    this.setNowTime(value);
  }
  protected updateSearch(event: Event): void {
    const value = (event.target as HTMLInputElement).value;
    this.searchTerm.set(value);
    this.setQueryParam('q', value);
    this.resetListAfterFilterChange();
  }
  private repositionOpenAgencyPicker(): void {
    const picker = this.agencyPicker()?.nativeElement;
    if (picker === undefined) {
      return;
    }
    if (!picker.matches(':popover-open')) {
      return;
    }
    const trigger = this.agencyTrigger()?.nativeElement;
    if (trigger !== undefined) {
      this.positionAgencyPicker(trigger, picker);
    }
  }
  protected positionAgencyPicker(trigger: HTMLElement, picker: HTMLElement): void {
    const bounds = trigger.getBoundingClientRect();
    const viewportHeight = document.documentElement.clientHeight;
    const gap = 4;
    const minimumSpaceBelow = 240;
    const spaceBelow = viewportHeight - bounds.bottom - 2 * gap;
    const spaceAbove = bounds.top - 2 * gap;
    const requiredSpaceBelow = Math.min(minimumSpaceBelow, spaceAbove);
    picker.style.setProperty('--agency-picker-left', `${bounds.left}px`);
    if (spaceBelow < requiredSpaceBelow) {
      picker.style.top = 'auto';
      picker.style.bottom = `${viewportHeight - bounds.top + gap}px`;
      picker.style.maxHeight = `${spaceAbove}px`;
    } else {
      picker.style.top = `${bounds.bottom + gap}px`;
      picker.style.bottom = 'auto';
      picker.style.maxHeight = `${spaceBelow}px`;
    }
  }
  protected resetAgencySearch(results: HTMLElement): void {
    this.agencySearch.set('');
    this.activeAgencyOptionKey.set(this.selectedAgencyOption()?.key);
    this.ensureActiveAgencyOptionIsVisible();
    results.scrollTop = 0;
  }
  protected onAgencyPickerToggle(picker: HTMLElement): void {
    if (picker.matches(':popover-open')) {
      this.revealActiveAgencyOption(this.activeAgencyOptionIndex());
    }
  }
  protected openAgencyPickerFromKeyboard(event: Event, trigger: HTMLButtonElement, picker: HTMLElement): void {
    event.preventDefault();
    if (!picker.matches(':popover-open')) {
      trigger.click();
    }
  }
  protected searchAgencies(value: string): void {
    this.agencySearch.set(value);
    const firstOption = this.matchingAgencyOptions()[0];
    this.activeAgencyOptionKey.set(firstOption?.key);
  }
  protected clearAgencySearch(search: HTMLInputElement): void {
    this.searchAgencies('');
    search.focus();
  }
  protected updateAgencyMessageFilter(checked: boolean): void {
    this.hideLowCountAgencies.set(checked);
    this.ensureActiveAgencyOptionIsVisible();
  }
  private ensureActiveAgencyOptionIsVisible(): void {
    if (this.activeAgencyOptionIndex() < 0) {
      const firstOption = this.matchingAgencyOptions()[0];
      this.activeAgencyOptionKey.set(firstOption?.key);
    }
  }
  private revealActiveAgencyOption(index: number): void {
    const results = this.agencyResults()?.nativeElement;
    if (results === undefined) {
      return;
    }
    if (index >= 0) {
      const option = results.children.item(index);
      if (option instanceof HTMLElement) {
        const optionBottom = option.offsetTop + option.offsetHeight;
        if (option.offsetTop < results.scrollTop) {
          results.scrollTop = option.offsetTop;
        } else if (optionBottom > results.scrollTop + results.clientHeight) {
          results.scrollTop = optionBottom - results.clientHeight;
        }
      }
    }
  }
  protected handleAgencySearchKey(event: KeyboardEvent, picker: HTMLElement): void {
    if (event.isComposing) {
      return;
    }
    const options = this.matchingAgencyOptions();
    const activeIndex = this.activeAgencyOptionIndex();
    switch (event.key) {
      case 'ArrowDown': {
        event.preventDefault();
        const nextIndex = Math.min(activeIndex + 1, options.length - 1);
        this.activeAgencyOptionKey.set(options[nextIndex]?.key);
        break;
      }
      case 'ArrowUp': {
        event.preventDefault();
        let nextIndex = options.length - 1;
        if (activeIndex >= 0) {
          nextIndex = Math.max(activeIndex - 1, 0);
        }
        this.activeAgencyOptionKey.set(options[nextIndex]?.key);
        break;
      }
      case 'Enter': {
        event.preventDefault();
        const option = options[activeIndex];
        if (option !== undefined) {
          this.selectAgencyOption(option, picker);
        }
        break;
      }
      case 'Escape': {
        event.preventDefault();
        picker.hidePopover();
        break;
      }
    }
  }
  protected selectAgencyOption(agency: AgencyOption, picker: HTMLElement): void {
    picker.hidePopover();
    if (agency.agencyId !== this.agencyFilter()) {
      this.applyAgencyFilter(agency.agencyId);
    }
    this.selectedAgencyOptionKey.set(agency.key);
  }
  protected applyAgencyFilter(agency: string, updateUrl = true): void {
    this.agencyFilter.set(agency);
    this.selectedAgencyOptionKey.set(undefined);
    this.unmatchedAgency.set(undefined);
    if (!agency) {
      this.showStaticOnlyTrips.set(false);
      this.setQueryParam('show_static', '');
    }
    this.pendingAgency = undefined;
    if (updateUrl) this.setQueryParam('agency', agency);
    this.groupByRouteShortName.set(false);
    this.expandedRouteShortNames.set(new Set());
    this.resetListAfterFilterChange();
  }
  private resolveUrlAgency(): void {
    const requested = this.pendingAgency;
    this.pendingAgency = undefined;
    if (!requested) return;
    const items = this.items();
    const bySboid = items.find((item) => item.dto.businessOrganisation?.sboid === requested);
    const match = bySboid ?? items.find((item) => item.agencyId === requested);
    let agencyId = match?.agencyId ?? this.agenciesById()?.get(requested)?.agency_id;
    if (agencyId === undefined) {
      const listed = this.goRealtimeAgencies().find(agency => agency.entry.sboid === requested || agency.agencyId === requested);
      agencyId = listed?.agencyId;
    }
    this.applyAgencyFilter(agencyId ?? requested, false);
    if (agencyId === undefined && requested !== '_no_agency') {
      this.unmatchedAgency.set(requested);
    }
  }
  protected updateRouteType(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.routeTypeFilter.set(value);
    this.setQueryParam('route_type', /^\d+$/.test(value) ? value : '');
    this.resetListAfterFilterChange();
  }
  protected updateRelationship(event: Event): void {
    const value = (event.target as HTMLSelectElement).value;
    this.relationshipFilter.set(value);
    this.setQueryParam('status', value);
    this.resetListAfterFilterChange();
  }
  protected updateActiveTripsOnly(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.activeTripsPreference.set(checked);
    if (checked) {
      this.setQueryParam('active', '');
    } else {
      this.setQueryParam('active', 'no');
    }
    this.resetListAfterFilterChange();
  }
  private setQueryParam(name: string, value: string): void {
    const url = new URL(window.location.href);
    if (value) url.searchParams.set(name, value);
    else url.searchParams.delete(name);
    window.history.replaceState(window.history.state, '', url);
    this.query.set(url.search);
  }
  protected updateShowStaticOnlyTrips(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked && this.canShowStaticOnlyTrips();
    this.showStaticOnlyTrips.set(checked);
    this.setQueryParam('show_static', checked ? 'yes' : '');
    this.resetListAfterFilterChange();
  }
  protected updateGroupByRouteShortName(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked && this.canGroupByRouteShortName();
    this.groupByRouteShortName.set(checked);
    const firstGroup = this.timelineGroups()[0];
    this.expandedRouteShortNames.set(checked && firstGroup ? new Set([firstGroup.name]) : new Set());
    this.resetListAfterFilterChange();
  }
  private resetListAfterFilterChange(): void {
    this.syncNowTimeFromUrl();
    window.clearTimeout(this.filterResetTimer);
    this.filterResetTimer = window.setTimeout(() => {
      const first = this.activeView() !== 'errors' && this.groupByRouteShortName() && this.canGroupByRouteShortName()
        ? this.timelineGroups()[0]?.rows[0]?.item
        : this.filteredItems()[0];
      this.selectedId.set(first?.id);
      this.timelineScroll()?.nativeElement.scrollTo({ top: 0 });
      this.messageViewport()?.scrollToIndex(0);
      this.filterResetTimer = undefined;
    }, 200);
  }
  protected toggleRouteShortName(name: string): void {
    this.expandedRouteShortNames.update((current) => {
      const expanded = new Set(current);
      if (expanded.has(name)) expanded.delete(name);
      else expanded.add(name);
      return expanded;
    });
  }
  protected expandAllRouteShortNames(): void {
    this.expandedRouteShortNames.set(new Set(this.timelineGroups().map((group) => group.name)));
  }
  protected collapseAllRouteShortNames(): void {
    this.expandedRouteShortNames.set(new Set());
  }
  protected toggleFilters(): void { this.filtersExpanded.update((value) => !value); }
  protected toggleTimelineControls(): void {
    if (this.activeView() === 'map') {
      this.mapViewControlsExpanded.update(value => !value);
    } else {
      this.timelineViewControlsExpanded.update(value => !value);
    }
  }

  protected delayLabel(seconds?: number): string {
    if (seconds === undefined) return '';
    const sign = seconds > 0 ? '+' : '';
    return `${sign}${Math.round(seconds / 60)} min`;
  }

  protected agencyLabel(item: TripUpdate): string {
    return item.agencyName;
  }

  protected agencyDetailLabel(item: TripUpdate): string {
    const organisation = item.dto.businessOrganisation;
    if (organisation) {
      const label = `${organisation.abbreviationDe} · ${organisation.descriptionDe}`;
      return label;
    }
    return item.agencyName;
  }

  protected routeTypeLabel(routeType: number): string {
    return extendedRouteTypeLabel(routeType);
  }

  protected routeLabel(item: TripUpdate): string {
    const shortName = item.dto.route?.route_short_name?.trim();
    if (!shortName) return item.routeId;
    const prefix = item.dto.route?.route_desc?.trim();
    return prefix && !shortName.toLocaleLowerCase().startsWith(prefix.toLocaleLowerCase())
      ? `${prefix}${shortName}` : shortName;
  }

  protected gtfsRouteUrl(item: TripUpdate): string {
    return `${APP_URLS.gtfsChRoutes}?route=${encodeURIComponent(item.routeId)}`;
  }

  protected ojpTripUrl(originalTripId: string): string | undefined {
    return originalTripId.startsWith('ch:1:sjyid:')
      ? `https://opentdatach.github.io/ojp-demo-app/trip?ref=${encodeURIComponent(originalTripId)}`
      : undefined;
  }

  protected atlasBusinessOrganisationUrl(item: TripUpdate): string {
    const sboid = item.dto.businessOrganisation?.sboid ?? '';
    return `${APP_URLS.atlasBusinessOrganisations}/${encodeURIComponent(sboid)}`;
  }

  protected delayClass(seconds?: number): string {
    if (seconds === undefined || seconds === 0) return 'text-bg-secondary';
    return seconds > 0 ? 'text-bg-danger' : 'text-bg-success';
  }

  protected signedMinutes(minutes: number): string {
    return `${minutes > 0 ? '+' : ''}${minutes}min`;
  }

  protected dayMinuteLabel(minutes?: number): string {
    if (minutes === undefined) return '—';
    const wholeMinutes = Math.floor(minutes);
    const dayOffset = Math.floor(wholeMinutes / 1_440);
    const minuteOfDay = ((wholeMinutes % 1_440) + 1_440) % 1_440;
    const hours = Math.floor(minuteOfDay / 60).toString().padStart(2, '0');
    const mins = (minuteOfDay % 60).toString().padStart(2, '0');
    return `${hours}:${mins}${dayOffset ? ` (+${dayOffset}d)` : ''}`;
  }

  protected timelineDateTimeLabel(minutes: number): string {
    const feedDay = this.metadata()?.feedDay;
    if (!feedDay) return this.dayMinuteLabel(minutes);
    const wholeMinutes = Math.floor(minutes);
    const dayOffset = Math.floor(wholeMinutes / 1_440);
    const minuteOfDay = ((wholeMinutes % 1_440) + 1_440) % 1_440;
    const date = new Date(`${feedDay}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + dayOffset);
    const hours = Math.floor(minuteOfDay / 60).toString().padStart(2, '0');
    const mins = (minuteOfDay % 60).toString().padStart(2, '0');
    return `${date.toISOString().slice(0, 10)} ${hours}:${mins}`;
  }

  private positionTimelineAtNow(): void {
    window.requestAnimationFrame(() => {
      const element = this.timelineScroll()?.nativeElement;
      const nowLeft = this.timelineNowLeft();
      if (!element || nowLeft === undefined) return;
      const leadWidth = TIMELINE_LEAD_MINUTES / TIMELINE_CELL_MINUTES * TIMELINE_CELL_WIDTH;
      element.scrollLeft = Math.max(0, Math.min(nowLeft - leadWidth, element.scrollWidth - element.clientWidth));
    });
  }

  private routeTypeKey(item: TripUpdate): string {
    const routeType = item.dto.route?.route_type;
    return routeType === undefined ? '_no_route_type' : String(routeType);
  }

  private isActiveAtNow(item: TripUpdate): boolean {
    if (this.timelineStatus() !== 'ready') return true;
    const now = this.nowDayMinute();
    const departure = item.departureDayMinutes;
    const arrival = item.arrivalDayMinutes;
    return departure !== undefined && arrival !== undefined
      && departure <= now && now <= arrival;
  }

  private async loadSelectedStaticTrip(gtfsDay: string, tripId: string): Promise<void> {
    const key = `${gtfsDay}|${tripId}`;
    if (this.staticTripState().key === key) return;
    this.staticTripState.set({ key, status: 'loading' });
    try {
      const detail = await this.gtfsStatic.loadTrip(gtfsDay, tripId);
      if (this.staticTripState().key === key) {
        this.staticTripState.set({ key, status: 'loaded', detail });
      }
    } catch (error: unknown) {
      if (this.staticTripState().key === key) {
        this.staticTripState.set({
          key,
          status: 'error',
          message: error instanceof Error ? error.message : 'Unknown GTFS trip error.'
        });
      }
    }
  }
}

function activeTripCountsAt(
  timeRangesByAgency: ReadonlyMap<string, readonly number[]>, minute: number
): ReadonlyMap<string, number> {
  const activeByAgency = new Map<string, number>();
  for (const [agencyId, timeRanges] of timeRangesByAgency) {
    let active = 0;
    for (let index = 0; index < timeRanges.length; index += 2) {
      if (timeRanges[index] <= minute && minute <= timeRanges[index + 1]) {
        active++;
      }
    }
    activeByAgency.set(agencyId, active);
  }
  return activeByAgency;
}

function sumAgencyCounts(countsByAgency: ReadonlyMap<string, number>): number {
  let total = 0;
  for (const count of countsByAgency.values()) {
    total += count;
  }
  return total;
}

interface ParsedStaticStopTime {
  readonly stopId: string;
  readonly arrival?: string;
  readonly departure?: string;
}

function ojpSearchStopId(stopId?: string): string | undefined {
  if (!stopId || stopId === '—') return undefined;
  const sloid = /^(ch:1:sloid:[^:]+)(?::.*)?$/.exec(stopId);
  // GTFS-S can contain generated SLOIDs that OJP does not know:
  // ch:1:sloid:2207_gen:missingSLOID_pf:1 -> ch:1:sloid:2207 for TripRequest only.
  return sloid ? sloid[1].split('_gen', 1)[0] : stopId;
}

function scheduledSearchDateTime(day: string, departure: string): { day: string; time: string } | undefined {
  const match = /^(\d+):([0-5]\d)(?::[0-5]\d)?$/.exec(departure);
  if (!match) return undefined;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return undefined;
  const hour = Number(match[1]);
  date.setUTCDate(date.getUTCDate() + Math.floor(hour / 24));
  return {
    day: date.toISOString().slice(0, 10),
    time: `${String(hour % 24).padStart(2, '0')}:${match[2]}`
  };
}

function swissSearchDateTime(timestamp: number): { day: string; time: string } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(timestamp * 1_000)).map((part) => [part.type, part.value]));
  return {
    day: `${parts['year']}-${parts['month']}-${parts['day']}`,
    time: `${parts['hour']}:${parts['minute']}`
  };
}

function realtimeStopRow(stop: StopTimeUpdate, index: number, feedDay?: string, location?: StopJSON): StopTableRow {
  return {
    key: `realtime:${index}:${stop.stopId}`,
    sequence: stop.dto.stopSequence,
    stopId: stop.stopId,
    relationship: stop.relationship,
    arrival: formatEpochTime(stop.dto.arrival?.time),
    departure: formatEpochTime(stop.dto.departure?.time),
    delay: stop.effectiveDelay,
    isSkipped: stop.isSkipped,
    progressMinute: feedDay ? stopProgressMinute(stop, undefined, undefined, undefined, feedDay) : undefined,
    arrivalMinute: feedDay && stop.dto.arrival?.time !== undefined
      ? swissDayMinute(stop.dto.arrival.time, feedDay) : undefined,
    departureMinute: feedDay && stop.dto.departure?.time !== undefined
      ? swissDayMinute(stop.dto.departure.time, feedDay) : undefined,
    longitude: location?.stop_lon,
    latitude: location?.stop_lat
  };
}

function effectiveStopMinute(
  event: { readonly delay?: number; readonly time?: number } | undefined,
  scheduledTime: string | undefined,
  startDate: string | undefined,
  feedDay: string
): number | undefined {
  if (event?.time !== undefined) return swissDayMinute(event.time, feedDay);
  const scheduled = scheduledTime ? scheduledDayMinute(scheduledTime, startDate, feedDay) : undefined;
  return scheduled === undefined ? undefined : scheduled + (event?.delay ?? 0) / 60;
}

function stopProgressMinute(
  realtime: StopTimeUpdate | undefined,
  scheduledDeparture: string | undefined,
  scheduledArrival: string | undefined,
  startDate: string | undefined,
  feedDay: string
): number | undefined {
  return effectiveStopMinute(realtime?.dto.departure ?? realtime?.dto.arrival,
    scheduledDeparture ?? scheduledArrival, startDate, feedDay);
}

function trafimageMapUrl([longitude, latitude]: Position): string {
  const radius = 6_378_137;
  const x = radius * longitude * Math.PI / 180;
  const y = radius * Math.log(Math.tan(Math.PI / 4 + latitude * Math.PI / 360));
  const url = new URL('https://maps2.trafimage.ch/ch.sbb.netzkarte');
  url.searchParams.set('baselayers', 'ch.sbb.netzkarte,ch.sbb.netzkarte.dark,ch.sbb.netzkarte.luftbild.group,ch.sbb.netzkarte.landeskarte,ch.sbb.netzkarte.landeskarte.grau');
  url.searchParams.set('display_srs', 'EPSG:2056');
  url.searchParams.set('lang', 'de');
  url.searchParams.set('layers', 'ch.sbb.puenktlichkeit-all,ch.sbb.netzkarte.buslinien');
  url.searchParams.set('x', String(x));
  url.searchParams.set('y', String(y));
  url.searchParams.set('z', '16');
  return url.toString();
}

function findBestStopMatch(
  staticStopId: string,
  staticIndex: number,
  candidates: ReadonlySet<StopTimeUpdate>
): StopTimeUpdate | undefined {
  let best: { stop: StopTimeUpdate; score: number } | undefined;
  let candidateIndex = 0;
  for (const stop of candidates) {
    const idScore = stopIdMatchScore(staticStopId, stop.stopId);
    if (idScore > 0) {
      const sequenceDistance = stop.dto.stopSequence === undefined
        ? Math.abs(staticIndex - candidateIndex)
        : Math.abs(staticIndex + 1 - stop.dto.stopSequence);
      const score = idScore * 1_000 - sequenceDistance;
      if (!best || score > best.score) best = { stop, score };
    }
    candidateIndex += 1;
  }
  return best?.stop;
}

function stopIdMatchScore(left: string, right: string): number {
  const normalizedLeft = normalizeStopId(left);
  const normalizedRight = normalizeStopId(right);
  if (!normalizedLeft || !normalizedRight) return 0;
  if (normalizedLeft === normalizedRight) return 3;

  const baseLeft = baseStopId(normalizedLeft);
  const baseRight = baseStopId(normalizedRight);
  if (baseLeft.length >= 5 && baseLeft === baseRight) return 2;
  if (Math.min(normalizedLeft.length, normalizedRight.length) >= 5
    && (normalizedLeft.startsWith(normalizedRight) || normalizedRight.startsWith(normalizedLeft))) return 1;
  return 0;
}

function normalizeStopId(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/[^a-z0-9:]/g, '');
}

function baseStopId(value: string): string {
  const parts = value.split(':').filter(Boolean);
  return parts.find((part) => /\d{5,}/.test(part)) ?? parts[0] ?? value;
}

function formatEpochTime(timestamp?: number): string | undefined {
  if (timestamp === undefined) return undefined;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).format(new Date(timestamp * 1_000));
}

function parseStaticStopTimes(value: string): ParsedStaticStopTime[] {
  if (!value.trim()) return [];
  return value.split(' -- ').map((entry) => {
    const [stopId = '', arrival = '', departure = ''] = entry.split('|');
    return {
      stopId,
      arrival: arrival || undefined,
      departure: departure || undefined
    };
  });
}

function eventDelay(
  event: { readonly delay?: number; readonly time?: number } | undefined,
  scheduledTime: string | undefined,
  startDate: string | undefined,
  feedDay: string
): number | undefined {
  if (event?.delay !== undefined) return event.delay;
  if (event?.time === undefined || !scheduledTime) return undefined;
  const actual = swissDayMinute(event.time, feedDay);
  const scheduled = scheduledDayMinute(scheduledTime, startDate, feedDay);
  return actual === undefined || scheduled === undefined ? undefined : Math.round((actual - scheduled) * 60);
}

function swissDayMinute(timestamp: number, feedDay: string): number | undefined {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
  }).formatToParts(new Date(timestamp * 1000)).map((part) => [part.type, part.value]));
  const date = `${parts['year']}-${parts['month']}-${parts['day']}`;
  const dayOffset = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${feedDay}T00:00:00Z`)) / 86_400_000;
  return dayOffset * 1_440 + Number(parts['hour']) * 60
    + Number(parts['minute']) + Number(parts['second']) / 60;
}

function scheduledDayMinute(time: string, startDate: string | undefined, feedDay: string): number | undefined {
  const match = /^(\d+):(\d{2})(?::(\d{2}))?$/.exec(time);
  if (!match) return undefined;
  const serviceDay = startDate && /^\d{8}$/.test(startDate)
    ? `${startDate.slice(0, 4)}-${startDate.slice(4, 6)}-${startDate.slice(6, 8)}`
    : feedDay;
  const dayOffset = (Date.parse(`${serviceDay}T00:00:00Z`) - Date.parse(`${feedDay}T00:00:00Z`)) / 86_400_000;
  return dayOffset * 1_440 + Number(match[1]) * 60 + Number(match[2]) + Number(match[3] ?? 0) / 60;
}

function buildServiceCalendarMonths(calendar: CalendarJSON, selectedStartDate?: string): ServiceCalendarMonth[] {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(calendar.start_date);
  if (!match || !/^[01]+$/.test(calendar.day_bits)) return [];
  const start = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !==
    `${match[1]}-${match[2]}-${match[3]}`) return [];

  const months: ServiceCalendarMonth[] = [];
  for (let index = 0; index < calendar.day_bits.length; index += 1) {
    const date = new Date(start.getTime() + index * 86_400_000);
    const key = date.toISOString().slice(0, 7);
    if (months.at(-1)?.key !== key) {
      months.push({
        key,
        label: new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date),
        leadingDays: Array.from({ length: (date.getUTCDay() + 6) % 7 }, (_, day) => day),
        days: []
      });
    }
    months.at(-1)!.days.push({
      date: date.toISOString().slice(0, 10),
      day: date.getUTCDate(),
      active: calendar.day_bits[index] === '1',
      selected: selectedStartDate === date.toISOString().slice(0, 10).replaceAll('-', '')
    });
  }
  return months;
}

function emptyParseState(status: ParseState['status']): ParseState {
  return { status, processed: 0, count: 0, elapsedMs: 0, message: '' };
}

function localTimeLabel(timestamp: number): string {
  const now = new Date(timestamp);
  return `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
}

function normalizeNowTime(input: string): string | undefined {
  let time = input.trim();
  if (/^\d{4}$/.test(time)) {
    const hours = time.slice(0, 2);
    const minutes = time.slice(2);
    time = `${hours}:${minutes}`;
  }
  if (!NOW_TIME_PATTERN.test(time)) {
    return undefined;
  }
  return time;
}

function formatBuildTime(timestamp: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Zurich',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    timeZoneName: 'short'
  }).formatToParts(new Date(timestamp));
  const part = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((candidate) => candidate.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')} ${part('timeZoneName')}`;
}

function readBuildInfo(): AppBuildInfo | undefined {
  const value = window.__GTFS_RT_BUILD_INFO__;
  return value?.commit && value.builtAt ? value : undefined;
}

declare global {
  interface Window {
    __GTFS_RT_BUILD_INFO__?: AppBuildInfo;
  }
}

function booleanFromQuery(value: string | null, defaultValue = false): boolean {
  if (value === null) {
    return defaultValue;
  }
  const normalizedValue = value.trim().toLowerCase();
  return ['yes', '1', 'true'].includes(normalizedValue);
}

function routeTypeFromQuery(value: string | null): string {
  if (!value || !/^\d+$/.test(value)) return '';
  const routeType = Number(value);
  return Number.isSafeInteger(routeType) ? String(routeType) : '';
}

function statusFromQuery(value: string | null): string {
  const status = value?.trim().toUpperCase() ?? '';
  return ['SCHEDULED', 'ADDED', 'UNSCHEDULED', 'CANCELED', 'REPLACEMENT', 'DUPLICATED', 'UNKNOWN'].includes(status)
    ? status : '';
}

function feedSourceFromQuery(search: string): FeedSource {
  const params = new URLSearchParams(search);
  const explicitUrl = params.get('gtfs-rt-url')?.trim();
  if (explicitUrl) {
    return { url: explicitUrl };
  }

  const snapshot = params.get('gtfs-rt-snapshot')?.trim();
  if (!snapshot) {
    return { url: APP_URLS.gtfsRtFeed };
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})-([01]\d|2[0-3])([0-5]\d)$/.exec(snapshot);
  const date = match && new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  if (!match || !date || Number.isNaN(date.getTime())
    || date.toISOString().slice(0, 10) !== `${match[1]}-${match[2]}-${match[3]}`) {
    return {
      url: APP_URLS.gtfsRtFeed,
      error: 'Invalid gtfs-rt-snapshot. Expected a valid YYYY-MM-DD-HHmm value.'
    };
  }
  return {
    snapshotId: snapshot,
    snapshotTime: `${match[4]}${match[5]}`,
    snapshotLabel: `${match[1]}-${match[2]}-${match[3]} ${match[4]}:${match[5]}`
  };
}
