from datetime import datetime

MAX_NODES = 12


def parse_dt(val):
    if not val:
        return None
    s = str(val).strip()
    if s.startswith("1900-01-01"):
        return None
    try:
        return datetime.strptime(s[:19], "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None


def fmt_dt(dt_obj):
    return dt_obj.strftime("%Y-%m-%d %H:%M:%S") if dt_obj else None


def fmt_dt_str(val):
    dt_obj = parse_dt(val)
    return fmt_dt(dt_obj) if dt_obj else val


def diff_minutes(dt_end, dt_start):
    if not dt_end or not dt_start:
        return None
    return round((dt_end - dt_start).total_seconds() / 60)


def compute_route_status(route_row: dict, last_seg: dict) -> str:
    if route_row.get('excelStatus'):
        return route_row['excelStatus']

    if route_row.get('canceled') == 1:
        return "Скасований"

    last_actual_arr = parse_dt(last_seg.get('actualArrival'))
    if last_actual_arr is not None:
        return "Доставлений"

    s1_actual_dep = parse_dt(route_row.get('s1ActualDeparture'))
    if s1_actual_dep is not None:
        return "Виконується"

    if route_row.get('actualVehicleType'):
        return "Спланований"

    return "Створений"

def get_departure_frds(r_segs: list, is_intercity: bool, fallback_frd: str) -> list:
    if not is_intercity or not r_segs:
        return [fallback_frd] if fallback_frd else []

    groups = []
    for s in r_segs:
        for reg in (s.get('originFRD'), s.get('destinationFRD')):
            clean = (reg or '').strip()
            if clean and (not groups or groups[-1] != clean):
                groups.append(clean)

    if len(groups) > 1:
        groups.pop()

    return groups if groups else ([fallback_frd] if fallback_frd else [])
def enrich_routes_data(routes_raw: list, segments_raw: list, scans_raw: list, origin_frd: str = ""):
    segs_by_route = {}
    for s in segments_raw:
        segs_by_route.setdefault(s['routeId'], []).append(s)

    scans_by_route = {}
    scans_by_route_seg = {}
    for sc in scans_raw:
        rid = sc['routeId']
        scans_by_route.setdefault(rid, []).append(sc)
        scans_by_route_seg.setdefault((rid, sc['segmentSequence']), []).append(sc)

    enriched_routes = []
    max_segments_found = 2

    for r in routes_raw:
        rid = r['routeId']
        is_intercity = (r.get('deliveryTypeId') == 2) or (r.get('deliveryType') == 'Міжрегіональна')

        r_segs = segs_by_route.get(rid, [])
        r_scans = scans_by_route.get(rid, [])

        if len(r_segs) > max_segments_found:
            max_segments_found = min(len(r_segs), MAX_NODES)

    frd_filter_set = {f.strip().lower() for f in origin_frd.split(',') if f.strip()} if origin_frd else set()

    for r in routes_raw:
        rid = r['routeId']
        is_intercity = (r.get('deliveryTypeId') == 2) or (r.get('deliveryType') == 'Міжрегіональна')

        r_segs = segs_by_route.get(rid, [])
        r_scans = scans_by_route.get(rid, [])

        first_seg = r_segs[0] if r_segs else {}
        last_seg = r_segs[-1] if r_segs else {}

        # Точная доочистка по региону выезда (убирает случаи, где регион только в последней группе)
        if frd_filter_set:
            dep_frds = get_departure_frds(r_segs, is_intercity, first_seg.get('originFRD') or '')
            if not (frd_filter_set & {x.lower() for x in dep_frds}):
                continue
        
        last_seg = r_segs[-1] if r_segs else {}

        status = compute_route_status(r, last_seg)

        total_mileage = round(sum(float(s.get('mileage') or 0) for s in r_segs), 2)
        total_weight = round(sum(float(sc.get('weight') or 0) for sc in r_scans), 2)

        capacity = float(r.get('capacity') or r.get('maxLoad') or 0)
        load_pct = round((total_weight / capacity) * 100, 1) if capacity > 0 else 0

        seg_metrics = {}
        segs_by_num = {s['segment']: s for s in r_segs}

        for i in range(1, MAX_NODES + 1):
            seg_obj = segs_by_num.get(i)
            seg_scans = scans_by_route_seg.get((rid, i), [])

            sched_dep_real = parse_dt(seg_obj.get('scheduledDeparture')) if seg_obj else None
            act_dep_real = parse_dt(seg_obj.get('actualDeparture')) if seg_obj else None

            end_times_real = [parse_dt(sc.get('dateTimeEnd')) for sc in seg_scans if parse_dt(sc.get('dateTimeEnd'))]
            max_load_end_real = max(end_times_real) if end_times_real else None

            seg_weight = round(sum(float(sc.get('weight') or 0) for sc in seg_scans), 2) if seg_scans else None

            # Сохраняем реальные (нормальные) даты
            seg_metrics[f'schedDep{i}'] = fmt_dt(sched_dep_real)
            seg_metrics[f'actDep{i}'] = fmt_dt(act_dep_real)
            seg_metrics[f'dev{i}'] = diff_minutes(act_dep_real, sched_dep_real)
            seg_metrics[f'loadEnd{i}'] = fmt_dt(max_load_end_real)
            seg_metrics[f'idle{i}'] = diff_minutes(act_dep_real, max_load_end_real)
            seg_metrics[f'weight{i}'] = seg_weight

        formatted_segs = [
            {
                **s,
                'scheduledDeparture': fmt_dt_str(s.get('scheduledDeparture')),
                'actualDeparture': fmt_dt_str(s.get('actualDeparture')),
                'scheduledArrival': fmt_dt_str(s.get('scheduledArrival')),
                'actualArrival': fmt_dt_str(s.get('actualArrival')),
            }
            for s in r_segs
        ]

        formatted_scans = [
            {
                **sc,
                'dateTime': fmt_dt_str(sc.get('dateTime')),
                'dateTimeEnd': fmt_dt_str(sc.get('dateTimeEnd')),
            }
            for sc in r_scans
        ]

        scan_numbers = sorted(list({sc['scanNumber'] for sc in r_scans if sc.get('scanNumber')}))

        containers_set = set()
        container_types_set = set()
        bdf_numbers_set = set()

        for sc in r_scans:
            for item in str(sc.get('containers') or '').split(','):
                if item.strip():
                    containers_set.add(item.strip())
            for item in str(sc.get('containerTypes') or '').split(','):
                if item.strip():
                    container_types_set.add(item.strip())
            for item in str(sc.get('bdfNumbers') or '').split(','):
                if item.strip():
                    bdf_numbers_set.add(item.strip())

        containers_list = sorted(containers_set)
        container_types_list = sorted(container_types_set)
        bdf_numbers_list = sorted(bdf_numbers_set)

        enriched_routes.append({
            **r,
            'isIntercity': is_intercity,
            's1ScheduledDeparture': fmt_dt_str(r.get('s1ScheduledDeparture')),
            's1ActualDeparture': fmt_dt_str(r.get('s1ActualDeparture')),
            'status': status,
            'segmentsCount': len(r_segs),
            'originFRD': first_seg.get('originFRD') or '—',
            'originCity': first_seg.get('originCity') or '—',
            'destinationCity': last_seg.get('destinationCity') or '—',
            'mileage': total_mileage,
            'totalWeight': total_weight,
            'loadPct': load_pct,
            'scanNumbersStr': ", ".join(scan_numbers) if scan_numbers else "—",
            'containersStr': ", ".join(containers_list) if containers_list else "—",
            'containersCount': len(containers_list),
            'containerTypesStr': ", ".join(container_types_list) if container_types_list else "—",
            'bdfNumbersStr': ", ".join(bdf_numbers_list) if bdf_numbers_list else "—",
            'scansCount': len(scan_numbers),
            **seg_metrics,
            'segments': formatted_segs,
            'scans': formatted_scans
        })

    return {
        'routes': enriched_routes,
        'maxSegments': max_segments_found
    }