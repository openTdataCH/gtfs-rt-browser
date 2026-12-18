# GTFS-RT Browser

[Open GTFS-RT Monitor](https://opentdatach.github.io/gtfs-rt-monitor/)

Browse and inspect GTFS-Realtime `TripUpdate` messages on an interactive timeline.
Search and filter trips by agency, route, relationship, and stop; compare updates
with GTFS static schedules, inspect stop times and delays, and open related OJP
requests. The app decodes large protobuf feeds in a worker to keep the UI responsive.

## Run

```bash
npm install
npm start
```

## URL parameters

| Parameter | Purpose |
| --- | --- |
| `agency` | Select an agency after the feed loads. Accepts either a business-organisation SBOID (for example, `ch:1:sboid:100001`) from the realtime feed or a GTFS-static `agency_id`. Exact matches are checked in that order. The GTFS agency lookup supplies the name for a selected agency with no matching realtime trips, shown with a zero count. An unknown agency shows no results, hides trip details, and leaves the map at its default Switzerland view. Changing the agency dropdown writes the GTFS `agency_id` to the URL. |
| `q` | Search the loaded messages by trip, route, vehicle, agency, SBOID, or stop ID. This does not select the agency dropdown. Editing the search box updates this parameter. |
| `active` | Enable **Active trips** at startup with `yes`, `1`, or `true` (case-insensitive). The checkbox writes `active=yes` when enabled and removes the parameter when disabled. |
| `show_static` | Enable **Show all GTFS-S trips** at startup with `yes`, `1`, or `true` (case-insensitive); requires an `agency` selection. The checkbox writes `show_static=yes` when enabled and removes it when disabled. Clearing the agency or switching views also removes it. Example: `?agency=146&show_static=yes`. |
| `route_type` | Filter by a numeric GTFS route type, such as `101`. The parameter is absent for **All route types** and **missing route type**. |
| `status` | Filter by GTFS-RT trip schedule relationship, such as `SCHEDULED`, `ADDED`, or `CANCELED`. The dropdown updates this parameter and removes it for **All relationships**. |

For example, `?agency=ch:1:sboid:100001&active=yes&route_type=101&status=SCHEDULED&q=ch:1:sloid:7000`
selects an agency and applies the other filters. The displayed **Now** time is
not a URL parameter; it starts at the OS time and can be changed in the UI.

