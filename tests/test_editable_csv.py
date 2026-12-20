"""Round-trip through the native HTTP API and isolated SQLite."""
import csv
import io

from fastapi.testclient import TestClient

from app import case_csv, storage
from app.main import app

client = TestClient(app)


def post(url, value):
    return client.post(url, content=value, headers={"Content-Type": "text/csv"})


def fixture():
    source = {"id": "TC-1", "title": "=Synthetic()", "steps": ["A | B"], "tags": ["x, y"]}
    return storage.save_run(kind="generate", feature="Synthetic", test_cases=[source])["run_id"]


def edit(source, value):
    rows = list(csv.reader(io.StringIO(source)))
    rows[2][2] = value
    buffer = io.StringIO(newline="")
    csv.writer(buffer).writerows(rows)
    return buffer.getvalue()


def test_editable_csv_roundtrip():
    run, decoy = fixture(), fixture()
    url = f"/api/runs/{run}/editable-csv"
    export = client.get(url)
    assert export.status_code == 200
    assert "'=Synthetic()" in export.text
    assert post(url, export.text).json() == {"rows": [{"line": 3, "status": "unchanged"}]}
    changed = edit(export.text, "New, title\ncontinued")
    response = post(url, changed + "bad,row\r\n")
    assert response.json() == {"rows": [{"line": 3, "status": "updated"}, {"line": 5, "status": "invalid"}]}
    [row] = storage.get_run(run)["test_cases"]
    assert (row["title"], row["version"], row["steps"], row["tags"]) == (
        "New, title\ncontinued", 2, ["A | B"], ["x, y"],
    )
    assert post(url, changed).json() == {"rows": [{"line": 3, "status": "conflict"}]}
    assert post(f"/api/runs/{decoy}/editable-csv", changed).status_code == 422
    assert storage.get_run(decoy)["test_cases"][0]["title"] == "=Synthetic()"


def test_editable_csv_rejects_fatal_input_and_ambiguous_identity():
    run = fixture()
    url = f"/api/runs/{run}/editable-csv"
    [before] = storage.get_run(run)["test_cases"]
    edited = edit(client.get(url).text, "New title")
    duplicate = edited + f"{before['db_id']},wrong,Invalid row\r\n"
    assert post(url, duplicate).json() == {
        "rows": [{"line": 3, "status": "duplicate"}, {"line": 4, "status": "invalid"}],
    }
    assert post(url, edited + '"broken').status_code == 422
    assert post(url, "ID,Title\nTC-1,Edited").status_code == 422
    assert post(url, "a" * (case_csv.MAX_BYTES + 1)).status_code == 413
    assert client.post(url, json={"csv": edited}).status_code == 415
    assert storage.get_run(run)["test_cases"] == [before]


def test_editable_csv_escaping_preserves_literal_apostrophe():
    run = fixture()
    url = f"/api/runs/{run}/editable-csv"
    assert post(url, edit(client.get(url).text, "''=Literal()")).json() == {
        "rows": [{"line": 3, "status": "updated"}],
    }
    exported = client.get(url).text
    assert "''=Literal()" in exported
    assert post(url, exported).json() == {"rows": [{"line": 3, "status": "unchanged"}]}
    assert storage.get_run(run)["test_cases"][0]["title"] == "'=Literal()"
