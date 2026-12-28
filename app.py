from flask import Flask, request, jsonify, send_from_directory, send_file
from flask_cors import CORS
from waitress import serve
import os
import io
import openpyxl
from openpyxl.styles import PatternFill, Font, Alignment, Border, Side
from db import fetch_routes_from_dwh, fetch_prev_dopkas_from_dwh
from calculations import enrich_routes_data
from excel_loader import parse_uploaded_excels

app = Flask(__name__)
CORS(app)

BASE_DIR = os.path.dirname(os.path.abspath(__file__))


@app.route('/')
def index():
    return send_from_directory(BASE_DIR, 'index.html')

@app.route('/api/routes', methods=['GET'])
def get_routes():
    date_from = request.args.get('date_from', '').strip()
    date_to = request.args.get('date_to', '').strip()
    origin_code = request.args.get('origin_code', '').strip()
    origin_frd = request.args.get('origin_frd', '').strip()
    delivery_type = request.args.get('delivery_type', '').strip()
    route_number = request.args.get('route_number', '').strip()

    if not date_from or not date_to:
        return jsonify({'error': 'Параметри date_from та date_to є обов\'язковими'}), 400

    try:
        routes_raw, segments_raw, scans_raw = fetch_routes_from_dwh(
            date_from=date_from,
            date_to=date_to,
            origin_code=origin_code,
            origin_frd=origin_frd,
            delivery_type=delivery_type,
            route_number=route_number
        )
        result = enrich_routes_data(routes_raw, segments_raw, scans_raw, origin_frd=origin_frd)
        return jsonify(result)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/check_prev_dopkas', methods=['POST'])
def check_prev_dopkas():
    payload = request.get_json(silent=True) or {}
    date_from = str(payload.get('date_from', '')).strip()
    date_to = str(payload.get('date_to', '')).strip()

    if not date_from or not date_to:
        return jsonify({'dopkas': []})

    try:
        rows = fetch_prev_dopkas_from_dwh(date_from, date_to)
        return jsonify({'dopkas': rows})
    except Exception as e:
        return jsonify({'error': str(e), 'dopkas': []}), 500
    
@app.route('/api/upload_excel', methods=['POST'])
def upload_excel():
    routes_files = [f for f in request.files.getlist('routes_file') if f and f.filename != '']
    scans_files = [f for f in request.files.getlist('scans_file') if f and f.filename != '']

    if not routes_files:
        return jsonify({'error': 'Не обрано жодного файлу з рейсами (.xlsx)'}), 400

    try:
        routes_bytes = [f.read() for f in routes_files]
        scans_bytes = [f.read() for f in scans_files]
        d_type = request.form.get('delivery_type', '').strip()
        # print("DEBUG EXCEL FILTERS -> delivery_type:", repr(d_type), "| date_from:", request.form.get('date_from'))
        routes_raw, segments_raw, scans_raw = parse_uploaded_excels(
            routes_bytes_list=routes_bytes,
            scans_bytes_list=scans_bytes,
            date_from=request.form.get('date_from', '').strip(),
            date_to=request.form.get('date_to', '').strip(),
            origin_code=request.form.get('origin_code', '').strip(),
            origin_frd=request.form.get('origin_frd', '').strip(),
            delivery_type=request.form.get('delivery_type', '').strip(),
            route_number=request.form.get('route_number', '').strip()
        )
        result = enrich_routes_data(routes_raw, segments_raw, scans_raw)
        return jsonify(result)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@app.route('/api/export_excel', methods=['POST'])
def export_excel():
    payload = request.get_json(silent=True) or {}
    headers = payload.get('headers', [])
    rows = payload.get('rows', [])
    filename = payload.get('filename', 'routes_efficiency.xlsx')

    if not headers or not rows:
        return jsonify({'error': 'Немає даних для експорту'}), 400

    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "Ефективність рейсів"

    # Заливки ячеек (для колонки Маршрут и любых других колонок)
    fills = {
        'yellow': PatternFill(start_color="FFEB9C", end_color="FFEB9C", fill_type="solid"),
        'orange': PatternFill(start_color="FCD5B4", end_color="FCD5B4", fill_type="solid"),
        'red':    PatternFill(start_color="FFC7CE", end_color="FFC7CE", fill_type="solid"),
        'green':  PatternFill(start_color="C6EFCE", end_color="C6EFCE", fill_type="solid"),
    }

    # Цвета шрифта (задел для будущих условий с красным шрифтом)
    fonts = {
        'default': Font(name="Calibri", size=11, color="000000"),
        'red':     Font(name="Calibri", size=11, color="CC0000", bold=True),
        'green':   Font(name="Calibri", size=11, color="006100", bold=True),
    }

    header_fill = PatternFill(start_color="1E293B", end_color="1E293B", fill_type="solid")
    header_font = Font(name="Calibri", size=11, color="FFFFFF", bold=True)
    thin_side = Side(style='thin', color='D9D9D9')
    cell_border = Border(left=thin_side, right=thin_side, top=thin_side, bottom=thin_side)

    # 1. Записываем шапку
    ws.append(headers)
    for col_idx in range(1, len(headers) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = cell_border
    ws.freeze_panes = "A2"

    # 2. Записываем строки и применяем цвета фона и шрифта
    for r_idx, row_cells in enumerate(rows, start=2):
        values = [c.get('val') for c in row_cells]
        ws.append(values)
        for c_idx, cell_meta in enumerate(row_cells, start=1):
            cell = ws.cell(row=r_idx, column=c_idx)
            cell.border = cell_border

            bg = cell_meta.get('bg')
            if bg in fills:
                cell.fill = fills[bg]

            f_color = cell_meta.get('fontColor')
            cell.font = fonts.get(f_color, fonts['default'])

    # 3. Автоширина колонок
    for col in ws.columns:
        max_len = 0
        col_letter = col[0].column_letter
        for cell in col:
            val_len = len(str(cell.value or ""))
            if val_len > max_len:
                max_len = val_len
        ws.column_dimensions[col_letter].width = min(max(max_len + 3, 10), 45)

    output = io.BytesIO()
    wb.save(output)
    output.seek(0)

    return send_file(
        output,
        mimetype='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        as_attachment=True,
        download_name=filename
    )

if __name__ == '__main__':
    print("Сервер ефективності рейсів запущено на http://127.0.0.1:5000")
    serve(app, host='127.0.0.1', port=5000)