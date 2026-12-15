import { Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { AgencyJSON, GtfsDayTripTimelineRow, RouteJSON, StopJSON } from '../../gtfs-static/dto';
import {
  BusinessOrganisationDto, FeedMetadataDto, GoRealtimeAgencyDto, GoRealtimeIdentifiers, TripTimelineUpdateDto, TripUpdateDto
} from '../dto';
import type { GtfsRtFeedSource, GtfsRtParseRequest } from '../dto/feed-source.dto';
import { TripUpdate } from '../models';
import type { ShapesGraphMappings } from '../../map/shapes-graph';

interface AgencyLookupEvent {
  readonly type: 'agency-lookup';
  readonly agenciesById: ReadonlyMap<string, AgencyJSON>;
  readonly organisationsByAgencyId: ReadonlyMap<string, BusinessOrganisationDto>;
  readonly goRealtimeAgencies: readonly GoRealtimeAgencyDto[];
  readonly goRealtimeIdentifiers: GoRealtimeIdentifiers;
}

export type GtfsRtStreamEvent =
  | { type: 'initial-lookups-ready' }
  | AgencyLookupEvent
  | { type: 'shapes-graph'; mappings: ShapesGraphMappings; tripsByAgency: ReadonlyMap<string, readonly GtfsDayTripTimelineRow[]> }
  | { type: 'shapes-graph-error'; message: string }
  | { type: 'metadata'; metadata: FeedMetadataDto }
  | { type: 'trip-updates'; updates: readonly TripUpdate[]; processed: number }
  | { type: 'trip-timelines'; updates: readonly TripTimelineUpdateDto[] }
  | { type: 'static-agency-trip-counts'; countsByAgency: ReadonlyMap<string, number>; timeRangesByAgency: ReadonlyMap<string, readonly number[]> }
  | { type: 'static-only-trips'; tripsByAgency: ReadonlyMap<string, readonly GtfsDayTripTimelineRow[]>; routesByRowid: ReadonlyMap<number, RouteJSON> }
  | { type: 'trip-timelines-error'; message: string }
  | { type: 'complete'; count: number }
  | { type: 'stops-lookup'; stopsById: ReadonlyMap<string, StopJSON> }
  | { type: 'stops-error'; message: string };

type WorkerResponse =
  | { type: 'initial-lookups-ready' }
  | AgencyLookupEvent
  | { type: 'shapes-graph'; mappings: ShapesGraphMappings; tripsByAgency: Map<string, GtfsDayTripTimelineRow[]> }
  | { type: 'shapes-graph-error'; message: string }
  | { type: 'metadata'; metadata: FeedMetadataDto }
  | { type: 'trip-updates'; updates: TripUpdateDto[]; processed: number }
  | { type: 'trip-timelines'; updates: TripTimelineUpdateDto[] }
  | { type: 'static-agency-trip-counts'; countsByAgency: Map<string, number>; timeRangesByAgency: Map<string, number[]> }
  | { type: 'static-only-trips'; tripsByAgency: Map<string, GtfsDayTripTimelineRow[]>; routesByRowid: Map<number, RouteJSON> }
  | { type: 'trip-timelines-error'; message: string }
  | { type: 'complete'; count: number }
  | { type: 'stops-lookup'; stopsById: Map<string, StopJSON> }
  | { type: 'stops-error'; message: string }
  | { type: 'worker-done' }
  | { type: 'error'; message: string };

@Injectable({ providedIn: 'root' })
export class GtfsRtStreamService {
  public streamTripUpdates(source: GtfsRtFeedSource): Observable<GtfsRtStreamEvent> {
    return new Observable((subscriber) => {
      const worker = new Worker(new URL('../workers/gtfs-rt-parser.worker', import.meta.url), { type: 'module' });

      worker.onmessage = ({ data }: MessageEvent<WorkerResponse>) => {
        if (data.type === 'error') {
          subscriber.error(new Error(data.message));
        } else if (data.type === 'trip-updates') {
          subscriber.next({ ...data, updates: data.updates.map((dto) => new TripUpdate(dto)) });
        } else if (data.type === 'worker-done') {
          subscriber.complete();
        } else {
          subscriber.next(data);
        }
      };
      worker.onerror = (event) => subscriber.error(new Error(event.message || 'GTFS-RT parser worker failed.'));
      const request: GtfsRtParseRequest = { type: 'parse', source };
      worker.postMessage(request);
      return () => worker.terminate();
    });
  }
}
