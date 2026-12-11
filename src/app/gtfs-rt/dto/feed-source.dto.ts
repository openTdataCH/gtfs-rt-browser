export type GtfsRtFeedSource =
  | { readonly url: string; readonly snapshotId?: never }
  | { readonly snapshotId: string; readonly url?: never };

export interface GtfsRtParseRequest {
  readonly type: 'parse';
  readonly source: GtfsRtFeedSource;
}
