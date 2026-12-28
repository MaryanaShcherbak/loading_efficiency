import io
import openpyxl
from datetime import datetime, timedelta

def _norm_str(val):
    if val is None:
        return ""
    return " ".join(str(val).replace("\xa0", " ").split())


def _fmt_excel_dt(val):
    if val is None or val == "":
        return None
    if isinstance(val, datetime):
        return val.strftime("%Y-%m-%d %H:%M:%S")
    s = str(val).strip()
    if not s or s.startswith("1900-01-01"):
        return None
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M", "%d.%m.%Y %H:%M:%S", "%d.%m.%Y %H:%M"):
        try:
            return datetime.strptime(s[:19], fmt).strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            continue
    return s[:19]


def _to_float(val, default=0.0):
    if val is None or val == "":
        return default
    if isinstance(val, (int, float)):
        return float(val)
    try:
        return float(str(val).replace(",", ".").replace(" ", ""))
    except ValueError:
        return default


def _to_int_str(val):
    if val is None or val == "":
        return ""
    if isinstance(val, int):
        return str(val)
    try:
        f = float(val)
        return str(int(f)) if f.is_integer() else str(val).strip()
    except ValueError:
        return str(val).strip()


def _get_col_map(headers_row):
    """Возвращает словарь {название_колонки: индекс} для быстрого доступа по индексу tuple."""
    col_map = {}
    if not headers_row:
        return col_map
    for idx, h in enumerate(headers_row):
        name = _norm_str(h)
        if name and name not in col_map:
            col_map[name] = idx
    return col_map


def _cell(row, col_map, col_name, default=None):
    idx = col_map.get(col_name)
    if idx is None or idx >= len(row):
        return default
    val = row[idx]
    return val if val is not None else default

def _match_top_filters(dt_str: str, is_intercity: bool, date_from: str, date_to: str,
                       origin_code: str, origin_frd: str, delivery_type: str, route_number: str,
                       s1_code: str, dep_frds: list, r_deliv: str, r_num: str) -> bool:
    # 1. Фильтр по номеру рейса
    if route_number and route_number.lower() not in r_num.lower():
        return False

    # 2. Фильтр по типу доставки
    if delivery_type and r_deliv.strip().lower() != delivery_type.strip().lower():
        return False

    # 3. Фильтр по первому подразделению (поддерживает ввод через запятую)
    if origin_code:
        codes = [c.strip().lower() for c in origin_code.split(',') if c.strip()]
        if codes and s1_code.lower() not in codes:
            return False

    # 4. Фильтр по региону выезда ФРД (с учётом транзитных узлов для межгорода)
    if origin_frd:
        frds = {f.strip().lower() for f in origin_frd.split(',') if f.strip()}
        route_frds = {r.lower() for r in dep_frds}
        if frds and not (frds & route_frds):
            return False

    # 5. Фильтр по диапазону дат (плановый выезд S1: логистический день для межгорода, календарный для остальных)
    if (date_from or date_to) and dt_str:
        try:
            dt_obj = datetime.strptime(dt_str[:19], "%Y-%m-%d %H:%M:%S")
            if is_intercity and dt_obj.hour < 12:
                dt_obj = dt_obj - timedelta(days=1)
            day_str = dt_obj.strftime("%Y-%m-%d")
            if date_from and day_str < date_from:
                return False
            if date_to and day_str > date_to:
                return False
        except ValueError:
            pass

    return True


def parse_uploaded_excels(routes_bytes_list: list, scans_bytes_list: list = None,
                          date_from: str = "", date_to: str = "",
                          origin_code: str = "", origin_frd: str = "",
                          delivery_type: str = "", route_number: str = ""):
    if scans_bytes_list is None:
        scans_bytes_list = []

    routes_raw = []
    segments_raw = []
    route_id_by_num = {}
    segs_by_num = {}
    seen_segs = set()

    # 1. Потоковое чтение файлов с рейсами
    for file_bytes in routes_bytes_list:
        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
        try:
            if "Рейси" not in wb.sheetnames or "Сегменти" not in wb.sheetnames:
                raise ValueError("У файлі рейсів мають бути аркуші «Рейси» та «Сегменти»")

            # Читаем лист "Сегменти"
            ws_seg = wb["Сегменти"]
            seg_iter = ws_seg.iter_rows(values_only=True)
            seg_cols = _get_col_map(next(seg_iter, None))

            idx_s_num = seg_cols.get("Номер")
            idx_s_seq = seg_cols.get("Сегмент")

            for row in seg_iter:
                if not row or idx_s_num is None or idx_s_num >= len(row):
                    continue
                num = _norm_str(row[idx_s_num])
                if not num:
                    continue
                seg_num = int(_to_float(row[idx_s_seq] if idx_s_seq is not None and idx_s_seq < len(row) else 0, 0))
                seg_key = (num, seg_num)
                if seg_key in seen_segs:
                    continue
                seen_segs.add(seg_key)

                segs_by_num.setdefault(num, []).append({
                    "segment": seg_num,
                    "originFRD": _norm_str(_cell(row, seg_cols, "Регіон виїзду")),
                    "destinationFRD": _norm_str(_cell(row, seg_cols, "Регіон приїзду")),
                    "originCity": _norm_str(_cell(row, seg_cols, "Населений пункт виїзду")),
                    "destinationCity": _norm_str(_cell(row, seg_cols, "Населений пункт приїзду")),
                    "scheduledDeparture": _fmt_excel_dt(_cell(row, seg_cols, "Графік виїзду")),
                    "actualDeparture": _fmt_excel_dt(_cell(row, seg_cols, "Факт виїзду")),
                    "scheduledArrival": _fmt_excel_dt(_cell(row, seg_cols, "Графік приїздy") or _cell(row, seg_cols, "Графік приїзду")),
                    "actualArrival": _fmt_excel_dt(_cell(row, seg_cols, "Факт приїзду")),
                    "originCode": _norm_str(_cell(row, seg_cols, "Вузол виїзду")),
                    "destinationCode": _norm_str(_cell(row, seg_cols, "Вузол приїзду")),
                    "mileage": _to_float(_cell(row, seg_cols, "Кілометраж"), 0)
                })

            # Читаем лист "Рейси"
            ws_rt = wb["Рейси"]
            rt_iter = ws_rt.iter_rows(values_only=True)
            rt_cols = _get_col_map(next(rt_iter, None))
            idx_r_num = rt_cols.get("Номер")

            for row in rt_iter:
                if not row or idx_r_num is None or idx_r_num >= len(row):
                    continue
                num = _norm_str(row[idx_r_num])
                if not num or num in route_id_by_num:
                    continue

                # 1. Сначала берём сегменты рейса (без привязки routeId), чтобы проверить фильтры
                r_segs = segs_by_num.get(num, [])
                r_segs.sort(key=lambda x: x["segment"])

                s1_row = r_segs[0] if r_segs else {}
                s1_sched = s1_row.get("scheduledDeparture") or _fmt_excel_dt(_cell(row, rt_cols, "Графік виїзду"))
                s1_act = s1_row.get("actualDeparture") or _fmt_excel_dt(_cell(row, rt_cols, "Факт виїзду"))

                row_delivery_type = _norm_str(_cell(row, rt_cols, "Тип доставки"))
                if row_delivery_type.lower() == "міська":
                    row_delivery_type = "Локальна"

                if row_delivery_type.lower() == "міжнародна":
                    continue

                is_intercity = (row_delivery_type == "Міжрегіональна")
                s1_code = s1_row.get("originCode") or _norm_str(_cell(row, rt_cols, "Вузол виїзду"))
                s1_frd = s1_row.get("originFRD") or _norm_str(_cell(row, rt_cols, "Регіон виїзду"))

                # Пропускаем рейсы с пустым регионом выезда (международные)
                if not s1_frd or s1_frd in ("—", "-"):
                    continue

                dep_frds = _get_departure_frds(r_segs, is_intercity, s1_frd)

                # 2. Проверяем верхние фильтры
                if not _match_top_filters(
                    dt_str=s1_sched,
                    is_intercity=is_intercity,
                    date_from=date_from,
                    date_to=date_to,
                    origin_code=origin_code,
                    origin_frd=origin_frd,
                    delivery_type=delivery_type,
                    route_number=route_number,
                    s1_code=s1_code,
                    dep_frds=dep_frds,
                    r_deliv=row_delivery_type,
                    r_num=num
                ):
                    continue

                # 3. Рейс прошёл фильтры — создаём route_id и привязываем сегменты
                route_id = f"XLS_{len(routes_raw) + 1}_{num}"
                route_id_by_num[num] = route_id

                for s in r_segs:
                    s["routeId"] = route_id
                    segments_raw.append(s)

                delivery_type_id = 2 if is_intercity else 0
                status_excel = _norm_str(_cell(row, rt_cols, "Статус"))
                hired_approved = _norm_str(_cell(row, rt_cols, "Найм (запит схвалено)"))
                is_hired = hired_approved if hired_approved in ("Так", "Ні") else "Ні"
                cap_val = _to_float(_cell(row, rt_cols, "Вантажопід'ємність"), 0)

                routes_raw.append({
                    "routeId": route_id,
                    "number": num,
                    "canceled": 1 if status_excel == "Скасований" else 0,
                    "excelStatus": status_excel,
                    "deliveryTypeId": delivery_type_id,
                    "s1OriginCode": s1_code,
                    "s1ScheduledDeparture": s1_sched,
                    "s1ActualDeparture": s1_act,
                    "vehicle": _norm_str(_cell(row, rt_cols, "Транспортний засіб")),
                    "route": _norm_str(_cell(row, rt_cols, "Маршрут")),
                    "deliveryType": row_delivery_type,
                    "loadingType": _norm_str(_cell(row, rt_cols, "Тип завантаження")),
                    "loadingFormat": _norm_str(_cell(row, rt_cols, "Формат завантаження")),
                    "planned": _norm_str(_cell(row, rt_cols, "Плановий")),
                    "actualVehicleType": _norm_str(_cell(row, rt_cols, "Фактичний тип ТЗ")),
                    "scheduledVehicleType": _norm_str(_cell(row, rt_cols, "Плановий тип ТЗ")),
                    "capacity": cap_val,
                    "maxLoad": cap_val,
                    "expenseType": _norm_str(_cell(row, rt_cols, "Тип розрахунку затрат")),
                    "creationReason": _norm_str(_cell(row, rt_cols, "Причина створення")),
                    "routeScheduleCode": _norm_str(_cell(row, rt_cols, "Код графіку")),
                    "routeScheduleNote": _norm_str(_cell(row, rt_cols, "Примітка про призначення")),
                    "routeScheduleNumber": _to_int_str(_cell(row, rt_cols, "Номер графіку")),
                    "isDeadline": _norm_str(_cell(row, rt_cols, "Дедлайн")),
                    "note": _norm_str(_cell(row, rt_cols, "Примітка")),
                    "partner": _norm_str(_cell(row, rt_cols, "Партнерський")),
                    "partnerRing": _norm_str(_cell(row, rt_cols, "Партнерське кільце")),
                    "isHiredCar": is_hired
                })
        finally:
            wb.close()

    # 2. Потоковое чтение файлов с ведомостями (сразу отсекаем лишние рейсы и операции)
    scans_raw = []
    seen_scans = set()

    for file_bytes in scans_bytes_list:
        wb = openpyxl.load_workbook(io.BytesIO(file_bytes), read_only=True, data_only=True)
        try:
            ws_sc = wb[wb.sheetnames[0]]
            sc_iter = ws_sc.iter_rows(values_only=True)
            sc_cols = _get_col_map(next(sc_iter, None))

            idx_op = sc_cols.get("Вид операции")
            idx_rnum = sc_cols.get("Номер рейса")
            idx_snum = sc_cols.get("Номер ведомости")
            idx_seq = sc_cols.get("Последовательность")
            idx_dt1 = sc_cols.get("Дата создания")
            idx_dt2 = sc_cols.get("Дата закрытия")
            idx_wh1 = sc_cols.get("Подразделение источник")
            idx_wh2 = sc_cols.get("Подразделение получатель")
            idx_w = sc_cols.get("Вес")
            idx_amt = sc_cols.get("Количество ШК по ВС")

            if idx_rnum is None:
                continue

            for row in sc_iter:
                if not row or idx_rnum >= len(row):
                    continue

                # Быстрая проверка номера рейса до парсинга остальных ячеек
                raw_rnum = row[idx_rnum]
                if not raw_rnum:
                    continue
                route_num = str(raw_rnum).strip()
                route_id = route_id_by_num.get(route_num)
                if not route_id:
                    continue

                # Фильтр по виду операции (только Loading)
                if idx_op is not None and idx_op < len(row) and row[idx_op] is not None:
                    op_val = str(row[idx_op]).strip()
                    if op_val and op_val != "Loading":
                        continue

                scan_num = _norm_str(row[idx_snum]) if (idx_snum is not None and idx_snum < len(row)) else ""
                seq_raw = _to_float(row[idx_seq] if (idx_seq is not None and idx_seq < len(row)) else 0, 0)
                seg_seq = int(seq_raw // 10) + 1

                scan_key = (route_num, scan_num, seg_seq)
                if scan_num and scan_key in seen_scans:
                    continue
                seen_scans.add(scan_key)

                scans_raw.append({
                    "routeId": route_id,
                    "segmentSequence": seg_seq,
                    "scanNumber": scan_num,
                    "dateTime": _fmt_excel_dt(row[idx_dt1] if (idx_dt1 is not None and idx_dt1 < len(row)) else None),
                    "dateTimeEnd": _fmt_excel_dt(row[idx_dt2] if (idx_dt2 is not None and idx_dt2 < len(row)) else None),
                    "whCreat": _norm_str(row[idx_wh1] if (idx_wh1 is not None and idx_wh1 < len(row)) else ""),
                    "whRec": _norm_str(row[idx_wh2] if (idx_wh2 is not None and idx_wh2 < len(row)) else ""),
                    "weight": _to_float(row[idx_w] if (idx_w is not None and idx_w < len(row)) else 0, 0),
                    "amount": _to_float(row[idx_amt] if (idx_amt is not None and idx_amt < len(row)) else 0, 0)
                })
        finally:
            wb.close()

    return routes_raw, segments_raw, scans_raw

def _get_departure_frds(r_segs: list, is_intercity: bool, fallback_frd: str) -> list:
    if not is_intercity or not r_segs:
        return [fallback_frd] if fallback_frd else []

    groups = []
    for s in r_segs:
        for reg in (s.get("originFRD"), s.get("destinationFRD")):
            clean = (reg or "").strip()
            if clean and (not groups or groups[-1] != clean):
                groups.append(clean)

    if len(groups) > 1:
        groups.pop()

    return groups if groups else ([fallback_frd] if fallback_frd else [])