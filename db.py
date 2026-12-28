import pyodbc

SERVER = "biadhock.np.work"
DATABASE = "DWH"
CONN_STR = f"DRIVER={{SQL Server}};SERVER={SERVER};DATABASE={DATABASE};Trusted_Connection=yes;"


def get_db_connection():
    return pyodbc.connect(CONN_STR)

def fetch_prev_dopkas_from_dwh(date_from: str, date_to: str):
    sql_query = """
    SET NOCOUNT ON;

    DECLARE @d1_cal DATETIME = CAST(? AS DATE);
    DECLARE @d2_cal DATETIME = DATEADD(DAY, 1, CAST(? AS DATE));
    DECLARE @d1_log DATETIME = DATEADD(HOUR, 12, @d1_cal);
    DECLARE @d2_log DATETIME = DATEADD(HOUR, 12, @d2_cal);

    SELECT
        tms.[$$delivery_type_id] AS deliveryTypeId,
        CASE
            WHEN tms.[$$delivery_type_id] = 4 OR dType.delivery_type_ua = N'Міська' THEN N'Локальна'
            ELSE dType.delivery_type_ua
        END AS deliveryType,
        City1.CityName AS originCity,
        CityLast.CityName AS destinationCity,
        CONVERT(VARCHAR(19), s1.scheduled_departure_ua, 120) AS s1ScheduledDeparture,
        CONVERT(VARCHAR(19), s2.scheduled_departure_ua, 120) AS s2ScheduledDeparture
    FROM [Prolog].[dm].[tms_route] tms WITH (NOLOCK)
    JOIN [Prolog].[dm].[tms_route_segments] s1 WITH (NOLOCK)
        ON s1.[$$tms_route_id] = tms.[$$tms_route_id]
       AND s1.[$$segment_sequence] = 1
    LEFT JOIN [Prolog].[dm].[tms_route_segments] s2 WITH (NOLOCK)
        ON s2.[$$tms_route_id] = tms.[$$tms_route_id]
       AND s2.[$$segment_sequence] = 2
    LEFT JOIN Prolog.sor.ctlg_delivery_type dType WITH (NOLOCK)
        ON dType.[$$delivery_type_id] = tms.[$$delivery_type_id]
    JOIN [Prolog].[sor].[tms_route_notes] rnc WITH (NOLOCK)
        ON rnc.[$$tms_route_id] = tms.[$$tms_route_id]
       AND rnc.[$$note_type] = 'creation-reason'
    LEFT JOIN [DWH].[dim].[dimCatalogWarehouses] wh1 WITH (NOLOCK)
        ON wh1.whID = s1.[$$origin_localization_np_daxnpu_warehouse_id]
    LEFT JOIN dwh.dim.dimCatalogCities City1 WITH (NOLOCK)
        ON City1.iCityID = wh1.GeoCityID
    OUTER APPLY (
        SELECT TOP 1 seg.[$$destination_localization_np_daxnpu_warehouse_id] AS dest_wh_id
        FROM [Prolog].[dm].[tms_route_segments] seg WITH (NOLOCK)
        WHERE seg.[$$tms_route_id] = tms.[$$tms_route_id]
        ORDER BY seg.[$$segment_sequence] DESC
    ) slast
    LEFT JOIN [DWH].[dim].[dimCatalogWarehouses] whLast WITH (NOLOCK)
        ON whLast.whID = slast.dest_wh_id
    LEFT JOIN dwh.dim.dimCatalogCities CityLast WITH (NOLOCK)
        ON CityLast.iCityID = whLast.GeoCityID
    WHERE tms.is_dax_planned = 0
      AND ISNULL(tms.canceled, 0) = 0
      AND ISNULL(dType.delivery_type_ua, N'') <> N'Міжнародна'
      AND s1.actual_departure_ua IS NOT NULL
      AND s1.actual_departure_ua > '1900-01-01'
      AND (
          rnc.[reason_change_mile_ref_rec_id] LIKE N'%Допка%'
          OR LOWER(rnc.[reason_change_mile_ref_rec_id]) LIKE '%extra vehicle%'
      )
      AND (
          (
              (tms.[$$delivery_type_id] = 2 OR dType.delivery_type_ua = N'Міжрегіональна')
              AND COALESCE(NULLIF(s1.scheduled_departure_ua, '1900-01-01'), s2.scheduled_departure_ua) >= @d1_log
              AND COALESCE(NULLIF(s1.scheduled_departure_ua, '1900-01-01'), s2.scheduled_departure_ua) < @d2_log
          )
          OR
          (
              ISNULL(tms.[$$delivery_type_id], 0) <> 2
              AND ISNULL(dType.delivery_type_ua, N'') <> N'Міжрегіональна'
              AND COALESCE(NULLIF(s1.scheduled_departure_ua, '1900-01-01'), s2.scheduled_departure_ua) >= @d1_cal
              AND COALESCE(NULLIF(s1.scheduled_departure_ua, '1900-01-01'), s2.scheduled_departure_ua) < @d2_cal
          )
      );
    """

    conn = None
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute(sql_query, [date_from, date_to])
        cols = [c[0] for c in cursor.description]
        return [dict(zip(cols, r)) for r in cursor.fetchall()]
    finally:
        if conn:
            conn.close()
def fetch_routes_from_dwh(date_from: str, date_to: str,
                          origin_code: str = "", origin_frd: str = "",
                          delivery_type: str = "", route_number: str = ""):
    where_clauses = ["ISNULL(dType.delivery_type_ua, N'') <> N'Міжнародна'"]
    params = [date_from, date_to]
    frd_joins = ""

    # Условие по датам: для Міжрегіональна ($$delivery_type_id = 2) логистические сутки (12:00 - 11:59),
    # для остальных — календарные сутки (00:00 - 23:59)
    delivery_map = {
        "Міжрегіональна": 2,
        "Регіональна": 3,
        "Міська": 4,
        "Адресна": 5,
    }

    if delivery_type == "Міжрегіональна":
        where_clauses.append("(tms.[$$delivery_type_id] = 2 OR dType.delivery_type_ua = N'Міжрегіональна')")
        where_clauses.append("s1.scheduled_departure_ua >= @d1_log AND s1.scheduled_departure_ua < @d2_log")
    elif delivery_type == "Локальна":
        where_clauses.append("(tms.[$$delivery_type_id] = 4 OR dType.delivery_type_ua IN (N'Міська', N'Локальна'))")
        where_clauses.append("s1.scheduled_departure_ua >= @d1_cal AND s1.scheduled_departure_ua < @d2_cal")
    elif delivery_type:
        where_clauses.append("dType.delivery_type_ua = ?")
        params.append(delivery_type)
        where_clauses.append("s1.scheduled_departure_ua >= @d1_cal AND s1.scheduled_departure_ua < @d2_cal")
    else:
        where_clauses.append("""(
            ((tms.[$$delivery_type_id] = 2 OR dType.delivery_type_ua = N'Міжрегіональна') AND s1.scheduled_departure_ua >= @d1_log AND s1.scheduled_departure_ua < @d2_log)
            OR
            (ISNULL(tms.[$$delivery_type_id], 0) <> 2 AND ISNULL(dType.delivery_type_ua, N'') <> N'Міжрегіональна' AND s1.scheduled_departure_ua >= @d1_cal AND s1.scheduled_departure_ua < @d2_cal)
        )""")

    if origin_frd:
        frds = [f.strip() for f in origin_frd.split(',') if f.strip()]
        if frds:
            if len(frds) == 1:
                frd_cond = "FRD_f.CityName = ?"
                params.append(frds[0])
            else:
                placeholders = ",".join(["?"] * len(frds))
                frd_cond = f"FRD_f.CityName IN ({placeholders})"
                params.extend(frds)

            # Для межгорода ищем по любому сегменту выезда, для остальных типов — только по 1-му сегменту
            where_clauses.append(f"""EXISTS (
                SELECT 1
                FROM [Prolog].[dm].[tms_route_segments] sf WITH (NOLOCK)
                JOIN [DWH].[dim].[dimCatalogWarehouses] wh_f WITH (NOLOCK)
                    ON wh_f.whID = sf.[$$origin_localization_np_daxnpu_warehouse_id]
                JOIN dwh.dim.dimCatalogCities City_f WITH (NOLOCK)
                    ON City_f.iCityID = wh_f.GeoCityID
                JOIN dwh.dim.dimCatalogCities FRD_f WITH (NOLOCK)
                    ON FRD_f.iCityID = City_f.iRegionalCenterID
                WHERE sf.[$$tms_route_id] = tms.[$$tms_route_id]
                  AND (
                      sf.[$$segment_sequence] = 1
                      OR tms.[$$delivery_type_id] = 2
                      OR dType.delivery_type_ua = N'Міжрегіональна'
                  )
                  AND {frd_cond}
            )""")

    if origin_code:
        codes = [c.strip() for c in origin_code.split(',') if c.strip()]
        if len(codes) == 1:
            where_clauses.append("s1.origin_code = ?")
            params.append(codes[0])
        elif len(codes) > 1:
            placeholders = ",".join(["?"] * len(codes))
            where_clauses.append(f"s1.origin_code IN ({placeholders})")
            params.extend(codes)

    if route_number:
        where_clauses.append("tms.number LIKE ?")
        params.append(f"%{route_number}%")

    where_sql = " AND ".join(where_clauses)

    sql_query = f"""
    SET NOCOUNT ON;

    DECLARE @d1_cal DATETIME = CAST(? AS DATE);
    DECLARE @d2_cal DATETIME = DATEADD(DAY, 1, CAST(? AS DATE));
    DECLARE @d1_log DATETIME = DATEADD(HOUR, 12, @d1_cal);
    DECLARE @d2_log DATETIME = DATEADD(HOUR, 12, @d2_cal);

    DROP TABLE IF EXISTS #TargetRoutes;

    SELECT
        tms.[$$tms_route_id],
        tms.number,
        tms.canceled,
        tms.vehicle_id,
        tms.[$$route_node_sequence],
        tms.is_dax_planned,
        tms.route_reason_creation_id,
        tms.route_schedule_note,
        tms.localization_np_daxnpu_route_schedule_number,
        tms.is_deadline_schedule,
        tms.is_partnership,
        tms.is_partner_ring,
        tms.[$$loading_format_id],
        tms.[$$vehicle_loading_type_id],
        tms.[$$delivery_type_id],
        tms.[$$localization_np_daxnpu_vehicle_id],
        tms.[$$scheduled_vehicle_type_id],
        tms.[$$accessorial_recalc_type_id],
        tms.max_load,
        s1.origin_code AS s1_origin_code,
        s1.scheduled_departure_ua AS s1_scheduled_departure,
        s1.actual_departure_ua AS s1_actual_departure,
        TRANSLATE(
            REPLACE(REPLACE(UPPER(CAST(tms.vehicle_id AS NVARCHAR(50))), ' ', ''), '-', ''),
            N'АВЕІКМНОРСТХ',
            N'ABEIKMHOPCTX'
        ) AS plate_key
    INTO #TargetRoutes
    FROM [Prolog].[dm].[tms_route] tms WITH (NOLOCK)
    JOIN [Prolog].[dm].[tms_route_segments] s1 WITH (NOLOCK)
        ON s1.[$$tms_route_id] = tms.[$$tms_route_id]
       AND s1.[$$segment_sequence] = 1
    LEFT JOIN Prolog.sor.ctlg_delivery_type dType WITH (NOLOCK)
        ON dType.[$$delivery_type_id] = tms.[$$delivery_type_id]
    {frd_joins}
    WHERE {where_sql};

    CREATE CLUSTERED INDEX CIX_TargetRoutes ON #TargetRoutes([$$tms_route_id]);

    -- 1. РЕЙСЫ
    WITH TargetPlates AS (
        SELECT DISTINCT
            tr.plate_key
        FROM #TargetRoutes tr
        WHERE tr.plate_key IS NOT NULL
          AND tr.plate_key <> ''
    ),
    RankedVehiclesAWIS AS (
        SELECT
            tp.plate_key,
            v.Capacity,
            ROW_NUMBER() OVER (
                PARTITION BY tp.plate_key
                ORDER BY
                    CASE WHEN v.Capacity > 0 THEN 0 ELSE 1 END,
                    v.DeletionMark,
                    v.iVehicleID DESC
            ) AS rn
        FROM DWH.dim.dimCatalogVehicles_AWIS v WITH (NOLOCK)
        JOIN TargetPlates tp
            ON tp.plate_key = TRANSLATE(
                REPLACE(REPLACE(UPPER(CAST(v.Number AS NVARCHAR(50))), ' ', ''), '-', ''),
                N'АВЕІКМНОРСТХ',
                N'ABEIKMHOPCTX'
            )
        WHERE v.IsFolder = 0
    ),
    VehicleCapacity AS (
        SELECT
            rv.plate_key,
            rv.Capacity
        FROM RankedVehiclesAWIS rv
        WHERE rv.rn = 1
    ),
    DistinctRouteNotes AS (
        SELECT DISTINCT
            rn.[$$tms_route_id],
            CAST(rn.reason_change_mile_ref_rec_id AS NVARCHAR(MAX)) AS reason_id
        FROM [Prolog].[sor].[tms_route_notes] rn WITH (NOLOCK)
        JOIN #TargetRoutes tr ON tr.[$$tms_route_id] = rn.[$$tms_route_id]
        WHERE (rn.[note_text] NOT LIKE '%#%' OR rn.[note_text] IS NULL)
          AND rn.reason_change_mile_ref_rec_id IS NOT NULL
    ),
    AggregatedNotes AS (
        SELECT
            drn.[$$tms_route_id],
            STRING_AGG(drn.reason_id, '; ') AS note
        FROM DistinctRouteNotes drn
        GROUP BY drn.[$$tms_route_id]
    )
    SELECT
        tr.[$$tms_route_id] AS routeId,
        tr.number,
        tr.canceled,
        tr.[$$delivery_type_id] AS deliveryTypeId,
        tr.s1_origin_code AS s1OriginCode,
        CONVERT(VARCHAR(19), tr.s1_scheduled_departure, 120) AS s1ScheduledDeparture,
        CONVERT(VARCHAR(19), tr.s1_actual_departure, 120) AS s1ActualDeparture,
        tr.vehicle_id AS vehicle,
        tr.[$$route_node_sequence] AS route,
        CASE
            WHEN tr.[$$delivery_type_id] = 4 OR dType.delivery_type_ua = N'Міська' THEN N'Локальна'
            ELSE dType.delivery_type_ua
        END AS deliveryType,
        lt.vehicle_loading_type_ua AS loadingType,
        lf.loading_format_ru AS loadingFormat,
        IIF(tr.is_dax_planned = 0, N'Ні', N'Так') AS planned,
        vt.Description AS actualVehicleType,
        vt2.vehicle_type_ua AS scheduledVehicleType,
        IIF(ISNULL(v.Capacity, 0) = 0, c.Capacity, v.Capacity) AS capacity,
        tr.max_load AS maxLoad,
        art.accessorial_recalc_type_ua AS expenseType,
        rnc.[reason_change_mile_ref_rec_id] AS creationReason,
        tr.route_reason_creation_id AS routeScheduleCode,
        tr.route_schedule_note AS routeScheduleNote,
        tr.localization_np_daxnpu_route_schedule_number AS routeScheduleNumber,
        IIF(tr.is_deadline_schedule = 0, N'Ні', N'Так') AS isDeadline,
        an.note,
        IIF(tr.is_partnership = 0, N'Ні', N'Так') AS partner,
        IIF(tr.is_partner_ring = 0, N'Ні', N'Так') AS partnerRing,
        IIF(v.IsHiredCar = 0, N'Ні', N'Так') AS isHiredCar
    FROM #TargetRoutes tr
    LEFT JOIN [Prolog].[sor].ctlg_loading_format lf WITH (NOLOCK)
        ON lf.[$$loading_format_id] = tr.[$$loading_format_id]
    LEFT JOIN Prolog.sor.ctlg_vehicle_loading_type lt WITH (NOLOCK)
        ON lt.[$$vehicle_loading_type_id] = tr.[$$vehicle_loading_type_id]
    LEFT JOIN Prolog.sor.ctlg_delivery_type dType WITH (NOLOCK)
        ON dType.[$$delivery_type_id] = tr.[$$delivery_type_id]
    LEFT JOIN DWH.dim.dimCatalogVehicles v WITH (NOLOCK)
        ON v.iVehicleID = tr.[$$localization_np_daxnpu_vehicle_id]
    LEFT JOIN VehicleCapacity c
        ON c.plate_key = tr.plate_key
    LEFT JOIN dwh.dim.dimCatalogVehicleType vt WITH (NOLOCK)
        ON vt.iVehicleTypeID = v.iVehicleTypeID
    LEFT JOIN [Prolog].[sor].[ctlg_vehicle_type] vt2 WITH (NOLOCK)
        ON vt2.[$$vehicle_type_id] = tr.[$$scheduled_vehicle_type_id]
    LEFT JOIN [Prolog].[sor].[ctlg_accessorial_recalc_type] art WITH (NOLOCK)
        ON art.[$$accessorial_recalc_type_id] = tr.[$$accessorial_recalc_type_id]
    LEFT JOIN AggregatedNotes an
        ON an.[$$tms_route_id] = tr.[$$tms_route_id]
    LEFT JOIN [Prolog].[sor].[tms_route_notes] rnc WITH (NOLOCK)
        ON tr.[$$tms_route_id] = rnc.[$$tms_route_id]
       AND rnc.[$$note_type] = 'creation-reason';

    -- 2. СЕГМЕНТЫ
    SELECT
        seg.[$$tms_route_id] AS routeId,
        seg.[$$segment_sequence] AS segment,
        FRD1.CityName AS originFRD,
        FRD2.CityName AS destinationFRD,
        City1.CityName AS originCity,
        City2.CityName AS destinationCity,
        CONVERT(VARCHAR(19), seg.scheduled_departure_ua, 120) AS scheduledDeparture,
        CONVERT(VARCHAR(19), seg.actual_departure_ua, 120) AS actualDeparture,
        CONVERT(VARCHAR(19), seg.scheduled_arrival_ua, 120) AS scheduledArrival,
        CONVERT(VARCHAR(19), seg.actual_arrival_ua, 120) AS actualArrival,
        seg.origin_code AS originCode,
        seg.destination_code AS destinationCode,
        ISNULL(seg.mileage, 0) AS mileage
    FROM #TargetRoutes tr
    JOIN [Prolog].[dm].[tms_route_segments] seg WITH (NOLOCK)
        ON seg.[$$tms_route_id] = tr.[$$tms_route_id]
    LEFT JOIN [DWH].[dim].[dimCatalogWarehouses] wh2 WITH (NOLOCK)
        ON wh2.whID = seg.[$$destination_localization_np_daxnpu_warehouse_id]
    LEFT JOIN dwh.dim.dimCatalogCities City2 WITH (NOLOCK)
        ON City2.iCityID = wh2.GeoCityID
    LEFT JOIN [DWH].[dim].[dimCatalogWarehouses] wh1 WITH (NOLOCK)
        ON wh1.whID = seg.[$$origin_localization_np_daxnpu_warehouse_id]
    LEFT JOIN dwh.dim.dimCatalogCities City1 WITH (NOLOCK)
        ON City1.iCityID = wh1.GeoCityID
    LEFT JOIN dwh.dim.dimCatalogCities FRD1 WITH (NOLOCK)
        ON FRD1.iCityID = City1.iRegionalCenterID
    LEFT JOIN dwh.dim.dimCatalogCities FRD2 WITH (NOLOCK)
        ON FRD2.iCityID = City2.iRegionalCenterID
    ORDER BY seg.[$$tms_route_id], seg.[$$segment_sequence];

    -- 3. ВЕДОМОСТИ ЗАГРУЗКИ
    WITH BaseScans AS (
        SELECT
            tr.[$$tms_route_id] AS routeId,
            seg.[$$segment_sequence] AS segmentSequence,
            scan.iScanSheetID,
            scan.Number AS scanNumber,
            scan.DateTime AS scanDateTime,
            scan.iWarehouseCreatorID,
            scan.iWarehouseRecipientID
        FROM #TargetRoutes tr
        JOIN [Prolog].[dm].[tms_route_segments] seg WITH (NOLOCK)
            ON seg.[$$tms_route_id] = tr.[$$tms_route_id]
        JOIN DWH.[dm].[DocumentTripAX_ScanSheetsSegments_AWIS] aw WITH (NOLOCK)
            ON aw.iTripAX_AWISID = seg.[$$tms_route_id]
           AND aw.Code = seg.[$$segment_sequence]
        JOIN dwh.dm.DocumentScanSheet scan WITH (NOLOCK)
            ON scan.iScanSheetID = aw.iScanSheetID
        WHERE scan.iOperationTypeScanSheetID = 1
          AND scan.DeletionMark = 0
    )
    SELECT
        bs.routeId,
        bs.segmentSequence,
        bs.scanNumber,
        CONVERT(VARCHAR(19), bs.scanDateTime, 120) AS dateTime,
        CONVERT(VARCHAR(19), sc.DirectDateTimeEnd, 120) AS dateTimeEnd,
        wh_sen.INVENTLOCATIONID AS whCreat,
        wh_rec.INVENTLOCATIONID AS whRec,
        CAST(weic.Weight AS FLOAT) AS weight,
        CAST(wei.Weight AS FLOAT) AS amount,
        cnt.containers,
        cnt.containerTypes,
        cnt.bdfNumbers
    FROM BaseScans bs
    LEFT JOIN dwh.dm.InfoRegScanSheetWeight wei WITH (NOLOCK)
        ON wei.iScanSheetID = bs.iScanSheetID AND wei.Barcode = 'CARGO_COUNT'
    LEFT JOIN dwh.dm.InfoRegScanSheetWeight weic WITH (NOLOCK)
        ON weic.iScanSheetID = bs.iScanSheetID AND weic.Barcode <> 'CARGO_COUNT'
    LEFT JOIN dwh.dim.dimCatalogInventLocation_AX wh_sen WITH (NOLOCK)
        ON wh_sen.iWarehouseID = bs.iWarehouseCreatorID
    LEFT JOIN dwh.dim.dimCatalogInventLocation_AX wh_rec WITH (NOLOCK)
        ON wh_rec.iWarehouseID = bs.iWarehouseRecipientID
    CROSS APPLY (
        SELECT MAX(sd.ScanDate) AS DirectDateTimeEnd
        FROM dwh.dm.ScanHistoryDetailedDWH sd WITH (NOLOCK)
        WHERE sd.iScanSheetID = bs.iScanSheetID
    ) sc
    OUTER APPLY (
        SELECT
            STRING_AGG(CAST(x.ContainerBarcode AS NVARCHAR(MAX)), ', ') AS containers,
            STRING_AGG(CAST(x.ContainerType AS NVARCHAR(MAX)), ', ') AS containerTypes,
            STRING_AGG(CAST(x.BdfNumber AS NVARCHAR(MAX)), ', ') AS bdfNumbers
        FROM (
            SELECT DISTINCT
                NULLIF(LTRIM(RTRIM(scan2.ContainerBarcode)), '') AS ContainerBarcode,
                NULLIF(LTRIM(RTRIM(cv.SpecialPurposeDescription)), '') AS ContainerType,
                NULLIF(LTRIM(RTRIM(scan2.Number)), '') AS BdfNumber
            FROM dwh.dm.ScanHistoryDetailedDWH sd WITH (NOLOCK)
            JOIN dwh.dm.DocumentScanSheet scan2 WITH (NOLOCK)
                ON scan2.iScanSheetID = sd.iScanSheetID_BDF
            LEFT JOIN DWH.dim.dimCatalogVehicles_AWIS cv WITH (NOLOCK)
                ON cv.Number = scan2.ContainerBarcode
               AND cv.IsFolder = 0
            WHERE sd.iScanSheetID = bs.iScanSheetID
              AND sd.iScanSheetID_BDF IS NOT NULL
        ) x
    ) cnt
    ORDER BY bs.routeId, bs.segmentSequence, bs.scanNumber;
    """

    conn = None
    try:
        conn = get_db_connection()
        cursor = conn.cursor()
        cursor.execute(sql_query, params)

        def fetch_dict_rows():
            while cursor.description is None:
                if not cursor.nextset():
                    return []
            cols = [c[0] for c in cursor.description]
            rows = [dict(zip(cols, r)) for r in cursor.fetchall()]
            cursor.nextset()
            return rows

        routes_raw = fetch_dict_rows()
        segments_raw = fetch_dict_rows()
        scans_raw = fetch_dict_rows()

        return routes_raw, segments_raw, scans_raw
    finally:
        if conn:
            conn.close()