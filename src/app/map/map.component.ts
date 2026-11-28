import { afterNextRender, ChangeDetectionStrategy, Component, DestroyRef, effect, ElementRef, inject, input, output, signal, viewChild } from '@angular/core';
import type { FeatureCollection, LineString, Point, Position } from 'geojson';
import type { GeoJSONSource, Map as LibreMap, Popup } from 'maplibre-gl';
import { APP_URLS, withGtfsDay } from '../config';
import { MapService } from './map.service';
import type { MapStop } from './map-stop.model';
import { shapeEdgeBounds } from './shapes-graph';
import { estimateTripPosition, parseTripPolyline, type TripPositionUpdate } from './trip-position';

@Component({
  selector: 'app-map',
  providers: [MapService],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="trip-map" aria-label="Selected trip stops map">
      <div #container class="map-container" aria-label="Interactive map"></div>
      <div class="layer-manager" role="group" aria-label="Map layers">
        <div class="layer-manager-heading">
          Layers
          @if (agencyCode(); as code) {
            <span class="ms-1 fw-normal text-secondary">({{ code }} · {{ agencyId() }}@if (activeTripsOnly()) { · active })</span>
          } @else if (activeTripsOnly()) {
            <span class="ms-1 fw-normal text-secondary">(active)</span>
          }
        </div>
        <label>
          <input type="checkbox" [checked]="selectedTripVisible()" (change)="updateSelectedTripVisibility($event)">
          <svg class="layer-swatch" viewBox="0 0 26 18" aria-hidden="true" focusable="false" [style.color]="layerColors.selected">
            <polyline points="2,14 9,4 17,14 24,4" />
          </svg>
          <span>Selected Trip</span>
        </label>
        <label>
          <input type="checkbox" [checked]="resultShapesVisible()" (change)="updateResultShapesVisibility($event)">
          <svg class="layer-swatch" viewBox="0 0 26 18" aria-hidden="true" focusable="false" [style.color]="layerColors.filtered">
            <polyline points="2,14 9,4 17,14 24,4" />
          </svg>
          <span>Filtered Trips</span>
        </label>
        <label>
          <input type="checkbox" [checked]="shapesVisible()" (change)="updateShapesVisibility($event)">
          <svg class="layer-swatch" viewBox="0 0 26 18" aria-hidden="true" focusable="false" [style.color]="layerColors.shapes">
            <polyline points="2,14 9,4 17,14 24,4" />
          </svg>
          <span>GTFS-S Shapes</span>
        </label>
        @if (resultShapesStatus() === 'loading') {
          <div class="layer-status text-secondary" role="status">Loading filtered trip shapes…</div>
        } @else if (resultShapesStatus() === 'error') {
          <div class="layer-status text-danger" role="status" [title]="resultShapesError() || ''">Filtered trip shapes unavailable.</div>
        }
        <label>
          <input type="checkbox" [checked]="backgroundMapsVisible()" (change)="updateBackgroundMapsVisibility($event)">
          <svg class="layer-swatch" viewBox="0 0 26 18" aria-hidden="true" focusable="false" [style.color]="layerColors.background">
            <rect x="5" y="1" width="16" height="16" />
          </svg>
          <span>Background Map</span>
        </label>
        @if (externalMapUrl(); as url) {
          <a class="d-block mt-2" [href]="url" target="_blank" rel="noopener noreferrer"
            title="Approximate position interpolated between stops">TrafimageMap ↗</a>
        }
      </div>
      @if (graphError()) {
        <div class="graph-status small" role="status">The shapes graph could not be loaded.</div>
      }
      @if (state() !== 'ready') {
        <div class="map-status small" role="status">
          @if (state() === 'error') {
            <span>The basemap could not be loaded.</span>
            <button class="btn btn-sm btn-light" type="button" (click)="initialize()">Retry map</button>
          } @else { <span>Loading basemap…</span> }
        </div>
      }
    </section>
  `,
  styles: `
    :host { display: block; width: 100%; height: 100%; }
    .trip-map { position: relative; height: 100%; overflow: hidden; }
    .map-container { width: 100%; height: 100%; }
    .layer-manager { position: absolute; top: 10px; left: 10px; margin: 0;
      padding: .5rem .75rem; border: 0; border-radius: 4px; background: #fff;
      box-shadow: 0 0 0 2px #0000001a; font-size: .8rem; }
    .layer-manager-heading { margin: 0 0 .4rem;
      font-size: inherit; font-weight: 600; }
    .layer-manager label { display: flex; align-items: center; gap: .5rem; cursor: pointer; }
    .layer-manager label + label { margin-top: .25rem; }
    .layer-manager input { margin: 0; accent-color: #357abd; }
    .layer-swatch { width: 1.5rem; height: 1rem; flex: 0 0 auto; }
    .layer-swatch polyline { fill: none; stroke: currentColor; stroke-width: 3;
      stroke-linecap: round; stroke-linejoin: round; }
    .layer-swatch rect { fill: #eef1f4; stroke: currentColor; stroke-width: 1; }
    .layer-status { margin: .25rem 0; max-width: 13rem; font-size: .75rem; }
    .graph-status { position: absolute; bottom: 2rem; left: .5rem;
      padding: .25rem .5rem; border-radius: .25rem; background: #ffffffed; }
    .map-status { position: absolute; inset: 0; display: flex; align-items: center;
      justify-content: center; gap: .5rem; background: #ffffffd9; }
  `
})
export class MapComponent {
  protected readonly layerColors = {
    selected: '#357abd', filtered: '#e58b24', shapes: '#8060b3', background: '#9da4aa'
  } as const;
  private readonly excludedBasemapLayerIds: readonly string[] = ['landcover_wood', 'park'];
  readonly stops = input<readonly MapStop[]>([]);
  readonly tripId = input<string>();
  readonly gtfsDay = input.required<string>();
  readonly positionMinute = input<number>();
  readonly estimatedPositionChange = output<TripPositionUpdate>();
  readonly resultEdgeIds = input<readonly number[]>([]);
  readonly agencyEdgeIds = input<readonly number[] | undefined>(undefined);
  readonly staticShapeEdgeIds = input<readonly number[] | undefined>(undefined);
  readonly agencyCode = input<string>();
  readonly agencyId = input<string>();
  readonly activeTripsOnly = input(false);
  readonly tripFocusRequest = input(0);
  readonly externalMapUrl = input<string>();
  readonly resultShapesStatus = input<'loading' | 'ready' | 'error'>('loading');
  readonly resultShapesError = input<string>();
  protected readonly state = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly graphError = signal(false);
  protected readonly shapesVisible = signal(true);
  protected readonly selectedTripVisible = signal(true);
  protected readonly resultShapesVisible = signal(true);
  protected readonly backgroundMapsVisible = signal(true);
  private readonly mapService = inject(MapService);
  private readonly container = viewChild.required<ElementRef<HTMLElement>>('container');
  private readonly destroyRef = inject(DestroyRef);
  private libreMap?: LibreMap;
  private popup?: Popup;
  private stopData: FeatureCollection<Point> = { type: 'FeatureCollection', features: [] };
  private routeData: FeatureCollection<LineString> = { type: 'FeatureCollection', features: [] };
  private positionData: FeatureCollection<Point> = { type: 'FeatureCollection', features: [] };
  private readonly tripShape = signal<{ tripId: string; gtfsDay: string; coordinates: Position[] } | undefined>(undefined);
  private readonly shapeCache = new Map<string, Position[]>();
  private loadTimeout?: ReturnType<typeof setTimeout>;
  private appliedResultEdgeIds = new Set<number>();
  private appliedStaticEdgeIds = new Set<number>();
  private agencyOverviewActive = false;
  private cameraAgencyId?: string;
  private focusedTripId?: string;
  private lastTripFocusRequest = 0;
  private cancelAgencyFit?: () => void;

  constructor() {
    effect(() => this.updateResultShapeEdges(this.resultEdgeIds()));
    effect(() => this.updateStaticShapeEdges(this.staticShapeEdgeIds()));
    effect(() => {
      const agencyId = this.agencyId() ?? '';
      const edgeIds = this.agencyEdgeIds();
      if (agencyId !== this.cameraAgencyId) {
        this.cameraAgencyId = agencyId;
        this.focusedTripId = undefined;
      }
      // Late agency data must not override a trip the user already clicked.
      if (this.focusedTripId !== undefined) return;
      this.agencyOverviewActive = Boolean(agencyId && agencyId !== '_no_agency');
      this.fitAgency(edgeIds);
      if (!this.agencyOverviewActive) this.mapService.resetView();
    });
    effect(() => {
      const request = this.tripFocusRequest();
      if (request === this.lastTripFocusRequest) return;
      this.lastTripFocusRequest = request;
      this.focusedTripId = this.tripId();
      this.agencyOverviewActive = false;
      this.cancelAgencyFit?.();
      this.fitStops();
    });
    effect(onCleanup => {
      const tripId = this.tripId()?.trim();
      const gtfsDay = this.gtfsDay();
      this.tripShape.set(undefined);
      if (!tripId || tripId === '—') return;
      const controller = new AbortController();
      onCleanup(() => controller.abort());
      void this.loadTripShape(tripId, gtfsDay, controller.signal);
    });
    effect(() => {
      const shape = this.tripShape();
      this.setStops(this.stops(), shape && shape.tripId === this.tripId()?.trim() && shape.gtfsDay === this.gtfsDay()
        ? shape.coordinates : undefined);
    });
    effect(() => {
      const shape = this.tripShape();
      const position = estimateTripPosition(this.stops(), this.positionMinute(),
        shape && shape.tripId === this.tripId()?.trim() && shape.gtfsDay === this.gtfsDay() ? shape.coordinates : undefined);
      this.positionData = {
        type: 'FeatureCollection',
        features: position ? [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: position } }] : []
      };
      this.libreMap?.getSource<GeoJSONSource>('trip-position')?.setData(this.positionData);
      this.estimatedPositionChange.emit({ tripId: this.tripId(), minute: this.positionMinute(), coordinates: position });
    });
    afterNextRender(() => void this.initialize());
    this.destroyRef.onDestroy(() => {
      this.cancelAgencyFit?.();
      clearTimeout(this.loadTimeout);
      this.popup?.remove();
      this.libreMap = undefined;
      this.mapService.destroy();
    });
  }

  protected async initialize(): Promise<void> {
    this.cancelAgencyFit?.();
    clearTimeout(this.loadTimeout);
    this.popup?.remove();
    this.popup = undefined;
    this.libreMap = undefined;
    this.appliedResultEdgeIds.clear();
    this.appliedStaticEdgeIds.clear();
    this.state.set('loading');
    this.graphError.set(false);
    this.loadTimeout = setTimeout(() => this.state.set('error'), 20_000);
    try {
      const initialized = await this.mapService.init(this.container().nativeElement, () => {
        clearTimeout(this.loadTimeout);
        this.state.set('ready');
      }, event => {
        if (event.sourceId === 'shapes-graph') {
          this.graphError.set(true);
          return;
        }
        clearTimeout(this.loadTimeout);
        this.state.set('error');
      }, this.excludedBasemapLayerIds);
      if (!initialized || this.destroyRef.destroyed) return;
      this.libreMap = initialized.map;
      initialized.map.once('load', () => this.addLayers(initialized.map, initialized.Popup));
    } catch {
      if (this.destroyRef.destroyed) return;
      clearTimeout(this.loadTimeout);
      this.state.set('error');
    }
  }

  protected updateSelectedTripVisibility(event: Event): void {
    this.selectedTripVisible.set((event.target as HTMLInputElement).checked);
    this.applySelectedTripVisibility();
    if (!this.selectedTripVisible()) {
      this.popup?.remove();
      this.popup = undefined;
    }
  }

  private applySelectedTripVisibility(): void {
    for (const layerId of ['trip-route-casing', 'trip-route', 'trip-stops', 'trip-stop-numbers', 'trip-position-halo', 'trip-position']) {
      if (this.libreMap?.getLayer(layerId)) {
        this.libreMap.setLayoutProperty(layerId, 'visibility', this.selectedTripVisible() ? 'visible' : 'none');
      }
    }
  }

  protected updateShapesVisibility(event: Event): void {
    const visible = (event.target as HTMLInputElement).checked;
    this.shapesVisible.set(visible);
    if (this.libreMap?.getLayer('shapes-graph')) {
      this.libreMap.setLayoutProperty('shapes-graph', 'visibility', visible ? 'visible' : 'none');
      if (visible && this.agencyOverviewActive) this.fitAgency(this.agencyEdgeIds());
    }
  }

  protected updateResultShapesVisibility(event: Event): void {
    const visible = (event.target as HTMLInputElement).checked;
    this.resultShapesVisible.set(visible);
    if (this.libreMap?.getLayer('result-shapes')) {
      this.libreMap.setLayoutProperty('result-shapes', 'visibility', visible ? 'visible' : 'none');
    }
  }

  private fitAgency(edgeIds: readonly number[] | undefined): void {
    this.cancelAgencyFit?.();
    this.cancelAgencyFit = undefined;
    const map = this.libreMap;
    if (!map || !this.agencyOverviewActive || !map.getSource('shapes-graph')) return;
    if (!edgeIds?.length) {
      this.mapService.resetView();
      return;
    }
    const ids = new Set(edgeIds);
    const fit = () => {
      this.cancelAgencyFit = undefined;
      if (this.libreMap !== map || !this.agencyOverviewActive) return;
      const bounds = shapeEdgeBounds(map.querySourceFeatures('shapes-graph', { sourceLayer: 'trgraph' }), ids);
      if (bounds) map.fitBounds(bounds, { padding: 48, maxZoom: 14, duration: 0 });
    };
    // Load the national extent first; querying tiles in a previous trip's viewport
    // would measure only a clipped part of the next agency's network.
    map.once('idle', fit);
    this.cancelAgencyFit = () => map.off('idle', fit);
    this.mapService.resetView();
  }

  private updateResultShapeEdges(edgeIds: readonly number[]): void {
    this.appliedResultEdgeIds = this.updateShapeEdges(edgeIds, 'inResults', this.appliedResultEdgeIds);
  }

  private updateStaticShapeEdges(edgeIds: readonly number[] | undefined): void {
    this.appliedStaticEdgeIds = this.updateShapeEdges(edgeIds ?? [], 'inStaticSelection', this.appliedStaticEdgeIds);
    if (this.libreMap?.getLayer('shapes-graph')) {
      this.libreMap.setPaintProperty('shapes-graph', 'line-opacity', edgeIds === undefined ? 0.5
        : ['case', ['boolean', ['feature-state', 'inStaticSelection'], false], 0.5, 0]);
    }
  }

  private updateShapeEdges(edgeIds: readonly number[], stateKey: string, previous: Set<number>): Set<number> {
    const map = this.libreMap;
    if (!map?.getSource('shapes-graph')) return previous;
    const next = new Set(edgeIds);
    for (const id of previous) {
      if (!next.has(id)) map.removeFeatureState({ source: 'shapes-graph', sourceLayer: 'trgraph', id }, stateKey);
    }
    for (const id of next) {
      if (!previous.has(id)) {
        map.setFeatureState({ source: 'shapes-graph', sourceLayer: 'trgraph', id }, { [stateKey]: true });
      }
    }
    return next;
  }

  protected updateBackgroundMapsVisibility(event: Event): void {
    const visible = (event.target as HTMLInputElement).checked;
    this.backgroundMapsVisible.set(visible);
    if (this.libreMap?.getLayer('background-mask')) {
      this.libreMap.setLayoutProperty('background-mask', 'visibility', visible ? 'none' : 'visible');
    }
  }

  private addLayers(map: LibreMap, PopupType: typeof Popup): void {
    const firstLabelLayerId = map.getStyle().layers.find(layer => layer.type === 'symbol')?.id;
    map.addSource('background-mask', {
      type: 'geojson',
      data: {
        type: 'Feature', properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [-180, -85.051129], [180, -85.051129],
            [180, 85.051129], [-180, 85.051129], [-180, -85.051129]
          ]]
        }
      }
    });
    map.addLayer({
      id: 'background-mask', type: 'fill', source: 'background-mask',
      layout: { visibility: this.backgroundMapsVisible() ? 'none' : 'visible' },
      paint: { 'fill-color': '#fff', 'fill-opacity': 1, 'fill-antialias': false }
    }, firstLabelLayerId);
    map.addSource('shapes-graph', { type: 'vector', url: `pmtiles://${withGtfsDay(APP_URLS.shapesGraph, this.gtfsDay())}` });
    map.addLayer({
      id: 'shapes-graph', type: 'line', source: 'shapes-graph', 'source-layer': 'trgraph',
      layout: {
        'line-join': 'round', 'line-cap': 'round',
        visibility: this.shapesVisible() ? 'visible' : 'none'
      },
      paint: {
        'line-color': this.layerColors.shapes,
        'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.5, 14, 4],
        'line-opacity': 0.5
      }
    });
    this.updateStaticShapeEdges(this.staticShapeEdgeIds());
    map.addLayer({
      id: 'result-shapes', type: 'line', source: 'shapes-graph', 'source-layer': 'trgraph',
      layout: {
        'line-join': 'round', 'line-cap': 'round',
        visibility: this.resultShapesVisible() ? 'visible' : 'none'
      },
      paint: {
        'line-color': this.layerColors.filtered,
        'line-width': ['interpolate', ['linear'], ['zoom'], 6, 1.5, 14, 3.5],
        'line-opacity': ['case', ['boolean', ['feature-state', 'inResults'], false], 0.9, 0]
      }
    });
    this.updateResultShapeEdges(this.resultEdgeIds());
    map.addSource('trip-route', { type: 'geojson', data: this.routeData });
    map.addLayer({
      id: 'trip-route-casing', type: 'line', source: 'trip-route',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': '#fff', 'line-width': 8
      }
    });
    map.addLayer({
      id: 'trip-route', type: 'line', source: 'trip-route',
      layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: {
        'line-color': this.layerColors.selected, 'line-width': 5, 'line-opacity': 0.9
      }
    });
    map.addSource('trip-stops', { type: 'geojson', data: this.stopData });
    map.addLayer({
      id: 'trip-stops', type: 'circle', source: 'trip-stops',
      paint: { 'circle-radius': 5, 'circle-color': '#357abd', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 }
    });
    map.addLayer({
      id: 'trip-stop-numbers', type: 'symbol', source: 'trip-stops',
      layout: {
        'text-field': ['to-string', ['get', 'sequence']],
        'text-font': ['Noto Sans Regular'],
        'text-size': 14,
        'text-anchor': 'top-left',
        'text-offset': [0.35, 0.35],
        'text-allow-overlap': true,
        'text-ignore-placement': true
      },
      paint: { 'text-color': '#2764a6', 'text-halo-color': '#fff', 'text-halo-width': 2 }
    });
    map.addSource('trip-position', { type: 'geojson', data: this.positionData });
    map.addLayer({
      id: 'trip-position-halo', type: 'circle', source: 'trip-position',
      paint: { 'circle-radius': 15, 'circle-color': '#d63343', 'circle-opacity': 0.2 }
    });
    map.addLayer({
      id: 'trip-position', type: 'circle', source: 'trip-position',
      paint: { 'circle-radius': 8, 'circle-color': '#d63343', 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 }
    });
    this.applySelectedTripVisibility();
    map.on('click', 'trip-stops', event => {
      const feature = event.features?.[0];
      if (!feature || feature.geometry.type !== 'Point') return;
      const label = document.createElement('div');
      label.textContent = String(feature.properties?.['name'] || feature.properties?.['stopId'] || 'Stop');
      this.popup?.remove();
      this.popup = new PopupType().setLngLat(feature.geometry.coordinates as [number, number]).setDOMContent(label).addTo(map);
    });
    map.on('mouseenter', 'trip-stops', () => { map.getCanvas().style.cursor = 'pointer'; });
    map.on('mouseleave', 'trip-stops', () => { map.getCanvas().style.cursor = ''; });
    this.fitStops();
    this.fitAgency(this.agencyEdgeIds());
  }

  private async loadTripShape(tripId: string, gtfsDay: string, signal: AbortSignal): Promise<void> {
    try {
      const cacheKey = `${gtfsDay}|${tripId}`;
      let coordinates = this.shapeCache.get(cacheKey);
      if (!coordinates) {
        const url = withGtfsDay(`${APP_URLS.gtfsChTrips}/${encodeURIComponent(tripId)}/shape`, gtfsDay);
        const response = await fetch(url, { signal });
        if (!response.ok) return;
        coordinates = parseTripPolyline(await response.json());
        if (signal.aborted) return;
        if (this.shapeCache.size >= 100) this.shapeCache.delete(this.shapeCache.keys().next().value!);
        this.shapeCache.set(cacheKey, coordinates);
      }
      if (!signal.aborted) this.tripShape.set({ tripId, gtfsDay, coordinates });
    } catch {
      // Retain stop-to-stop beelines and straight-line position estimates if the shape is unavailable.
    }
  }

  private setStops(stops: readonly MapStop[], shape?: Position[]): void {
    this.popup?.remove();
    this.popup = undefined;
    this.stopData = {
      type: 'FeatureCollection',
      features: stops.flatMap((stop, index) => {
        const { longitude, latitude } = stop;
        if (longitude === undefined || latitude === undefined
          || !Number.isFinite(longitude) || !Number.isFinite(latitude)
          || Math.abs(longitude) > 180 || Math.abs(latitude) > 85) return [];
        return [{ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [longitude, latitude] },
          properties: { name: stop.name, stopId: stop.stopId, sequence: stop.sequence ?? index + 1, stopIndex: index } }];
      })
    };
    this.routeData = {
      type: 'FeatureCollection',
      features: shape ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: shape } }]
      : this.stopData.features.flatMap((feature, index) => {
        const next = this.stopData.features[index + 1];
        if (!next || next.properties?.['stopIndex'] !== feature.properties?.['stopIndex'] + 1) return [];
        return [{
          type: 'Feature' as const, properties: {},
          geometry: { type: 'LineString' as const, coordinates: [feature.geometry.coordinates, next.geometry.coordinates] }
        }];
      })
    };
    this.libreMap?.getSource<GeoJSONSource>('trip-route')?.setData(this.routeData);
    this.libreMap?.getSource<GeoJSONSource>('trip-stops')?.setData(this.stopData);
    this.fitStops();
  }

  private fitStops(): void {
    if (this.agencyOverviewActive) return;
    const tripId = this.tripId();
    if (!tripId) {
      this.mapService.resetView();
      return;
    }
    if (tripId !== this.focusedTripId) return;
    let west = Infinity;
    let south = Infinity;
    let east = -Infinity;
    let north = -Infinity;
    const extend = (point: number[]) => {
      west = Math.min(west, point[0]);
      south = Math.min(south, point[1]);
      east = Math.max(east, point[0]);
      north = Math.max(north, point[1]);
    };
    this.stopData.features.forEach(feature => extend(feature.geometry.coordinates));
    this.routeData.features.forEach(feature => feature.geometry.coordinates.forEach(extend));
    if (!Number.isFinite(west)) {
      return;
    }
    this.libreMap?.fitBounds([
      [west, south],
      [east, north]
    ], { padding: 35, maxZoom: 14, duration: 0 });
  }
}
