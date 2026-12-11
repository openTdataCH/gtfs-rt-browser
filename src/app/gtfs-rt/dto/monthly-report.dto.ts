type MonthlySnapshots<T> = Record<string, Record<string, T>>;
type AgencyCounts = Record<string, number>;

interface SnapshotMetadataDto {
  readonly report_dt: string;
  readonly gtfs_db_filename: string;
  readonly gtfs_db_age: number;
  readonly gtfs_rt_filename: string;
  readonly gtfs_rt_ts: number;
  readonly gtfs_rt_dt: string;
  readonly gtfs_rt_age: number;
  readonly total_rows_no: number;
  readonly total_active_rows_no?: number;
  readonly tripOK_routeOK_no: number;
  readonly tripOK_routeNOK_no: number;
  readonly tripNOK_routeOK_no: number;
  readonly tripNOK_routeNOK_no: number;
  readonly tripNOK_NOJP_no: number;
}

export interface GtfsRtStaticSnapshotReportDto {
  readonly metadata: SnapshotMetadataDto;
}

interface SnapshotComparisonDto {
  readonly compare_type: 'h' | 'w' | 'w_p';
  readonly map_days: Record<string, number>;
  readonly mean_value: number;
  readonly drop_line: number;
}

export interface GtfsRtStaticMonthlyReportDto {
  readonly last_update_dt: string;
  readonly comments: string;
  readonly report_days: MonthlySnapshots<SnapshotMetadataDto>;
  readonly compare_days: MonthlySnapshots<SnapshotComparisonDto>;
  readonly gtfs_rt_by_agency: MonthlySnapshots<AgencyCounts>;
  readonly gtfs_rt_active_by_agency: MonthlySnapshots<AgencyCounts>;
  readonly trips_active_by_agency?: MonthlySnapshots<AgencyCounts>;
}
