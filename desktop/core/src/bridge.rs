//! Temporary adapter for the legacy desktop service. No Python dependency in the default build.
use crate::{
    history::{History, Record},
    read,
};
use pyo3::{exceptions::PyRuntimeError, prelude::*, types::PyDict};
use rusqlite::{types::Value, Result};
use std::{collections::HashMap, path::PathBuf};

fn run<T: Send>(py: Python<'_>, f: impl FnOnce() -> Result<T> + Send) -> PyResult<T> {
    py.detach(f)
        .map_err(|e| PyRuntimeError::new_err(e.to_string()))
}
#[pyfunction]
fn init(py: Python<'_>, path: PathBuf) -> PyResult<()> {
    run(py, || read::init(&path))
}
#[pyfunction]
fn get_all(py: Python<'_>, path: PathBuf) -> PyResult<HashMap<i64, i64>> {
    run(py, || read::get_all(&path))
}
#[pyfunction]
fn mark_read(py: Python<'_>, path: PathBuf, gid: i64, ts: i64, now: i64) -> PyResult<i64> {
    run(py, || read::mark_read(&path, gid, ts, now))
}
#[pyfunction]
fn unread(py: Python<'_>, path: PathBuf, marks: HashMap<i64, i64>) -> PyResult<HashMap<i64, i64>> {
    run(py, || History::open(&path)?.counts(marks))
}
#[pyfunction]
fn latest(py: Python<'_>, path: PathBuf, gid: i64) -> PyResult<i64> {
    run(py, || History::open(&path)?.latest(gid))
}

type Rows = Vec<Py<PyDict>>;
fn rows(py: Python<'_>, records: Vec<Record>) -> PyResult<Rows> {
    records
        .into_iter()
        .map(|r| {
            let dict = PyDict::new(py);
            for (k, v) in r {
                match v {
                    Value::Integer(n) => dict.set_item(k, n)?,
                    Value::Text(s) => dict.set_item(k, s)?,
                    Value::Real(n) => dict.set_item(k, n)?,
                    Value::Null => dict.set_item(k, py.None())?,
                    Value::Blob(b) => dict.set_item(k, pyo3::types::PyBytes::new(py, &b))?,
                }
            }
            Ok(dict.unbind())
        })
        .collect()
}
fn query(
    py: Python<'_>,
    path: PathBuf,
    gids: Vec<i64>,
    op: impl FnOnce(&History, &[i64]) -> Result<Vec<i64>> + Send,
) -> PyResult<Rows> {
    rows(
        py,
        run(py, || {
            let db = History::open(&path)?;
            db.fetch(&gids, &op(&db, &gids)?)
        })?,
    )
}
#[pyfunction]
fn page(
    py: Python<'_>,
    path: PathBuf,
    gids: Vec<i64>,
    newer: bool,
    limit: i64,
    cursor: Option<(i64, i64)>,
) -> PyResult<Rows> {
    query(py, path, gids, |db, g| db.page(g, cursor, newer, limit))
}
#[pyfunction]
fn around(
    py: Python<'_>,
    path: PathBuf,
    gids: Vec<i64>,
    mid: String,
    before: i64,
    after: i64,
) -> PyResult<Rows> {
    query(py, path, gids, |db, g| db.around(g, &mid, before, after))
}
#[pyfunction]
fn day(
    py: Python<'_>,
    path: PathBuf,
    gids: Vec<i64>,
    start: i64,
    limit: i64,
) -> PyResult<(Rows, i64)> {
    let mut total = 0;
    let data = query(py, path, gids, |db, g| {
        let (ids, n) = db.day(g, start, limit)?;
        total = n;
        Ok(ids)
    })?;
    Ok((data, total))
}
#[pyfunction]
fn fetch(py: Python<'_>, path: PathBuf, gids: Vec<i64>, ids: Vec<i64>) -> PyResult<Rows> {
    rows(py, run(py, || History::open(&path)?.fetch(&gids, &ids))?)
}
#[pyfunction]
fn by_mids(py: Python<'_>, path: PathBuf, mids: Vec<String>, gid: Option<i64>) -> PyResult<Rows> {
    rows(py, run(py, || History::open(&path)?.by_mids(gid, mids))?)
}
#[pymodule]
fn wcd_core(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(write_group, m)?)?;
    m.add_class::<CometSession>()?;
    m.add_function(wrap_pyfunction!(resolve_quote, m)?)?;
    m.add_function(wrap_pyfunction!(display_message, m)?)?;
    m.add_function(wrap_pyfunction!(directory, m)?)?;
    m.add_function(wrap_pyfunction!(save_groups, m)?)?;
    m.add_function(wrap_pyfunction!(parse_attitude, m)?)?;
    m.add_function(wrap_pyfunction!(attitudes, m)?)?;
    m.add_function(wrap_pyfunction!(update_attitude, m)?)?;
    m.add_class::<LiveSocket>()?;
    m.add_class::<Reader>()?;
    m.add_function(wrap_pyfunction!(stats, m)?)?;
    m.add_function(wrap_pyfunction!(senders, m)?)?;
    m.add_function(wrap_pyfunction!(media_path, m)?)?;
    m.add_class::<Catchup>()?;
    m.add_class::<Writer>()?;
    m.add_function(wrap_pyfunction!(parse_message, m)?)?;
    m.add_function(wrap_pyfunction!(facets, m)?)?;
    m.add_function(wrap_pyfunction!(search, m)?)?;
    m.add_function(wrap_pyfunction!(parse_quote, m)?)?;
    m.add_function(wrap_pyfunction!(compose_quote, m)?)?;
    m.add_function(wrap_pyfunction!(parse_profile, m)?)?;
    m.add_function(wrap_pyfunction!(upload_file, m)?)?;
    m.add_function(wrap_pyfunction!(init, m)?)?;
    m.add_function(wrap_pyfunction!(get_all, m)?)?;
    m.add_function(wrap_pyfunction!(mark_read, m)?)?;
    m.add_function(wrap_pyfunction!(page, m)?)?;
    m.add_function(wrap_pyfunction!(around, m)?)?;
    m.add_function(wrap_pyfunction!(day, m)?)?;
    m.add_function(wrap_pyfunction!(fetch, m)?)?;
    m.add_function(wrap_pyfunction!(by_mids, m)?)?;
    m.add_function(wrap_pyfunction!(latest, m)?)?;
    m.add_function(wrap_pyfunction!(unread, m)?)?;
    Ok(())
}

#[pyfunction]
fn write_group(
    py: Python<'_>,
    action: &str,
    cookie: String,
    gid: i64,
    form: HashMap<String, String>,
) -> PyResult<(&'static str, String)> {
    use crate::outbox::{post, Operation::*, Outcome::*};
    let op = match action {
        "send" => Send,
        "recall" => Recall,
        "attitude" => Attitude,
        _ => return Err(PyRuntimeError::new_err("unknown operation")),
    };
    let (result, data) = py.detach(move || post(op, &cookie, gid, form));
    Ok((
        match result {
            Accepted => "ok",
            Rejected => "rejected",
            Unconfirmed => "unconfirmed",
            Expired => "expired",
        },
        data.to_string(),
    ))
}
#[pyclass]
struct CometSession(crate::comet::Comet);
#[pymethods]
impl CometSession {
    #[new]
    fn new(uid: String) -> Self {
        Self(crate::comet::Comet::new(uid))
    }
    fn handshake(&mut self) -> String {
        self.0.handshake().to_string()
    }
    fn bind(&mut self, reply: &str, sid: &str) -> Option<String> {
        self.0
            .bind(&serde_json::from_str(reply).ok()?, sid)
            .map(|v| v.to_string())
    }
    fn receive(&mut self, py: Python<'_>, raw: Vec<u8>) -> String {
        py.detach(|| serde_json::Value::Array(self.0.receive(&raw)).to_string())
    }
}
#[pyfunction]
fn upload_file(
    py: Python<'_>,
    cookie: String,
    gid: i64,
    path: PathBuf,
    name: String,
    image: bool,
    video: Option<(i64, i64, i64)>,
) -> PyResult<String> {
    py.detach(move || crate::upload::upload(&cookie, gid, &path, &name, image, video))
        .map_err(PyRuntimeError::new_err)
}
#[pyfunction]
fn parse_quote(text: &str) -> String {
    crate::text::parse(text).to_string()
}
#[pyfunction]
fn compose_quote(quoted: &str, own: &str, author: &str) -> PyResult<String> {
    crate::text::compose(quoted, own, author).map_err(pyo3::exceptions::PyValueError::new_err)
}
#[pyfunction]
fn parse_profile(text: &str, uid: &str) -> String {
    crate::text::profile(text, uid).to_string()
}
#[pyfunction]
fn search(py: Python<'_>, path: PathBuf, gids: Vec<i64>, request: String) -> PyResult<Rows> {
    let params = serde_json::from_str(&request)
        .map_err(|_| PyRuntimeError::new_err("invalid search request"))?;
    rows(
        py,
        run(py, || History::open(&path)?.search(&gids, &params))?,
    )
}
#[pyfunction]
fn facets(py: Python<'_>, path: PathBuf, gids: Vec<i64>) -> PyResult<String> {
    run(py, || Ok(History::open(&path)?.facets(&gids)?.to_string()))
}
#[pyfunction]
fn parse_message(py: Python<'_>, raw: String, gid: i64) -> PyResult<Option<String>> {
    py.detach(move || {
        let msg = serde_json::from_str(&raw).map_err(|_| "invalid message JSON")?;
        crate::archive::parse(&msg, gid).map(|v| v.map(|v| v.to_string()))
    })
    .map_err(pyo3::exceptions::PyValueError::new_err)
}

#[pyclass]
struct Writer(std::sync::Mutex<crate::archive::Archive>);
#[pymethods]
impl Writer {
    #[new]
    fn new(py: Python<'_>, path: PathBuf) -> PyResult<Self> {
        run(py, move || {
            Ok(Self(std::sync::Mutex::new(crate::archive::Archive::open(
                &path,
            )?)))
        })
    }
    fn save(&self, py: Python<'_>, msg: String, now: i64) -> PyResult<bool> {
        run(py, move || {
            let v = serde_json::from_str(&msg).map_err(|_| rusqlite::Error::InvalidQuery)?;
            self.0
                .lock()
                .map_err(|_| rusqlite::Error::InvalidQuery)?
                .save(&v, now)
        })
    }
}
#[pyclass]
struct Catchup(crate::sync::Catchup);
#[pymethods]
impl Catchup {
    #[new]
    #[pyo3(signature=(boundary,resume,top,up))]
    fn new(boundary: Option<u64>, resume: Option<u64>, top: Option<u64>, up: Option<u64>) -> Self {
        Self(crate::sync::Catchup::new(boundary, resume, top, up))
    }
    fn page(
        &mut self,
        oldest: u64,
        count: usize,
        dirty: bool,
        newest: Option<u64>,
    ) -> (
        bool,
        Option<u64>,
        Option<u64>,
        Option<u64>,
        Option<u64>,
        bool,
    ) {
        let s = self.0.page(oldest, newest, count, dirty);
        (s.joined, s.next, s.cursor, s.top, s.up, s.clear_up)
    }
}
#[pyfunction]
fn stats(py: Python<'_>, path: PathBuf, gid: i64) -> PyResult<String> {
    run(py, || Ok(History::open(&path)?.stats(gid)?.to_string()))
}
#[pyfunction]
fn senders(py: Python<'_>, path: PathBuf, gid: i64, limit: i64, recent: bool) -> PyResult<String> {
    run(py, || {
        Ok(
            serde_json::Value::Array(History::open(&path)?.senders(gid, limit, recent)?)
                .to_string(),
        )
    })
}
#[pyfunction]
fn media_path(py: Python<'_>, path: PathBuf, fid: String) -> PyResult<Option<String>> {
    run(py, || History::open(&path)?.media_path(&fid))
}
#[pyclass]
struct Reader(crate::upstream::Reader);
#[pymethods]
impl Reader {
    #[new]
    fn new(py: Python<'_>) -> PyResult<Self> {
        py.detach(crate::upstream::Reader::new)
            .map(Self)
            .map_err(|_| PyRuntimeError::new_err("network"))
    }
    fn fetch(
        &self,
        py: Python<'_>,
        cookie: String,
        kind: &str,
        gid: i64,
        count: u32,
        before: Option<String>,
    ) -> PyResult<String> {
        use crate::upstream::{Failure, Query};
        let q = match kind {
            "history" => Query::History { count, before },
            "members" => Query::Members { all: count > 20 },
            "nicks" => Query::Nicks,
            "contacts" => Query::Contacts,
            _ => return Err(PyRuntimeError::new_err("unknown query")),
        };
        py.detach(move || self.0.get(&cookie, gid, q).map(|v| v.to_string()))
            .map_err(|e| {
                PyRuntimeError::new_err(match e {
                    Failure::Expired => "expired",
                    Failure::Network => "network",
                    Failure::Rejected => "rejected",
                    Failure::RateLimited => "rate_limited",
                })
            })
    }
}
#[pyclass]
struct LiveSocket(std::sync::Mutex<crate::socket::Socket>);
fn socket_error(e: crate::socket::Error) -> PyErr {
    use crate::socket::Error::*;
    match e {
        Timeout => pyo3::exceptions::PyTimeoutError::new_err("WebIM timeout"),
        Handshake => pyo3::exceptions::PyConnectionError::new_err("WebIM handshake failed"),
        _ => pyo3::exceptions::PyOSError::new_err("WebIM connection closed"),
    }
}
#[pymethods]
impl LiveSocket {
    #[new]
    fn new(py: Python<'_>, cookie: String) -> PyResult<Self> {
        py.detach(move || crate::socket::Socket::connect(&cookie))
            .map(|s| Self(std::sync::Mutex::new(s)))
            .map_err(socket_error)
    }
    fn settimeout(&self, secs: u64) -> PyResult<()> {
        self.0.lock().unwrap().timeout(secs).map_err(socket_error)
    }
    fn send(&self, py: Python<'_>, data: String) -> PyResult<()> {
        py.detach(move || self.0.lock().unwrap().send(data))
            .map_err(socket_error)
    }
    fn recv<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, pyo3::types::PyBytes>> {
        let bytes = py
            .detach(|| self.0.lock().unwrap().receive())
            .map_err(socket_error)?;
        Ok(pyo3::types::PyBytes::new(py, &bytes))
    }
    fn close(&self, py: Python<'_>) {
        py.detach(|| self.0.lock().unwrap().close());
    }
}
#[pyfunction]
fn parse_attitude(data: &str) -> Option<String> {
    crate::attitude::push(&serde_json::from_str(data).ok()?).map(|v| v.to_string())
}
#[pyfunction]
fn attitudes(raw: &str, ad: &str) -> String {
    serde_json::Value::Array(crate::attitude::extract(
        &serde_json::from_str(raw).unwrap_or_default(),
        &serde_json::from_str(ad).unwrap_or_default(),
    ))
    .to_string()
}
#[pyfunction]
fn update_attitude(
    py: Python<'_>,
    path: PathBuf,
    gid: i64,
    mid: String,
    payload: String,
) -> PyResult<String> {
    run(py, move || {
        Ok(crate::attitude::update(&path, gid, &mid, &payload)?.to_string())
    })
}
#[pyfunction]
fn directory(raw: &str, kind: &str) -> PyResult<String> {
    let v = serde_json::from_str(raw).map_err(|_| PyRuntimeError::new_err("invalid group data"))?;
    Ok(match kind {
        "joined" => crate::directory::joined(&v),
        "roles" | "members" => crate::directory::members(&v, kind == "members"),
        _ => return Err(PyRuntimeError::new_err("unknown request")),
    }
    .to_string())
}
#[pyfunction]
fn save_groups(
    py: Python<'_>,
    path: PathBuf,
    gids: Vec<i64>,
    revision: String,
) -> PyResult<String> {
    py.detach(move || crate::directory::Config::save(&path, gids, &revision).map(|v| v.to_string()))
        .map_err(PyRuntimeError::new_err)
}
#[pyfunction]
fn display_message(
    py: Python<'_>,
    data: String,
    local: String,
    size: i64,
    note: String,
    by: Option<String>,
) -> Option<String> {
    py.detach(move || {
        crate::message::display(
            &serde_json::from_str(&data).ok()?,
            &local,
            size,
            &note,
            by.as_deref(),
        )
        .map(|v| v.to_string())
    })
}

#[pyfunction]
fn resolve_quote(
    py: Python<'_>,
    path: PathBuf,
    gid: i64,
    frag: String,
    ts: i64,
    exclude: String,
    clipped: bool,
) -> PyResult<String> {
    run(py, || {
        Ok(History::open(&path)?
            .resolve(gid, &frag, ts, &exclude, clipped)?
            .to_string())
    })
}
