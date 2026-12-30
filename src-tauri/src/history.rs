//! The Timeline's recording on disk: JSON lines, one file per UTC day. The UI makes the lines (src/history.ts);
//! here only their time `t` matters.
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const DAY_MS: u64 = 86_400_000;
/// Files older than this are deleted.
const KEEP_DAYS: u64 = 7;

fn file(dir: &Path, day: u64) -> PathBuf {
    dir.join(format!("{day}.jsonl"))
}

/// The days (since 1970) there is a file for.
fn days(dir: &Path) -> io::Result<Vec<u64>> {
    match fs::read_dir(dir) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(vec![]),
        entries => Ok(entries?
            .filter_map(|e| {
                e.ok()?
                    .file_name()
                    .to_str()?
                    .strip_suffix(".jsonl")?
                    .parse()
                    .ok()
            })
            .collect()),
    }
}

/// Add lines to the file of the day `now`, and drop the files that are too old.
pub fn append(dir: &Path, lines: &str, now: u64) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let day = now / DAY_MS;
    let path = file(dir, day);
    if !path.exists() {
        for old in days(dir)?.into_iter().filter(|d| d + KEEP_DAYS < day) {
            fs::remove_file(file(dir, old))?;
        }
    }
    // in one write, so that lines of two running apps don't mix
    let mut text = lines.trim_end().to_owned();
    text.push('\n');
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?
        .write_all(text.as_bytes())
}

/// The lines with `from <= t <= to`. Lines that aren't JSON (cut off by a crash) are left out.
pub fn read(dir: &Path, from: u64, to: u64) -> io::Result<String> {
    #[derive(serde::Deserialize)]
    struct Line {
        t: f64,
    }
    let mut out = String::new();
    let mut days = days(dir)?;
    days.sort_unstable();
    // a line is written after its time, so it may be in the file of the next day
    for day in days {
        if day < from / DAY_MS || day > to / DAY_MS + 1 {
            continue;
        }
        let bytes = fs::read(file(dir, day))?;
        for line in String::from_utf8_lossy(&bytes).lines() {
            if serde_json::from_str::<Line>(line)
                .is_ok_and(|l| l.t >= from as f64 && l.t <= to as f64)
            {
                out.push_str(line);
                out.push('\n');
            }
        }
    }
    Ok(out)
}

pub fn clear(dir: &Path) -> io::Result<()> {
    for day in days(dir)? {
        fs::remove_file(file(dir, day))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_read_prune_clear() {
        let dir = std::env::temp_dir().join(format!("wifisight-history-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(read(&dir, 0, u64::MAX / 2).unwrap(), "");
        clear(&dir).unwrap();

        let d = |n: u64| (20_000 + n) * DAY_MS;
        append(&dir, "{\"t\":1,\"k\":\"x\"}", d(0)).unwrap();
        let late = format!("{{\"t\":{},\"k\":\"late\"}}", d(1) - 1000);
        append(&dir, &late, d(1) + 1000).unwrap(); // began before midnight
        fs::OpenOptions::new()
            .append(true)
            .open(file(&dir, 20_001))
            .unwrap()
            .write_all(b"{\"t\":17\n")
            .unwrap();
        let next = format!("{{\"t\":{},\"k\":\"next\"}}\n", d(1) + 2000);
        append(&dir, &next, d(1) + 2000).unwrap();
        assert_eq!(
            read(&dir, d(0), d(1) + 5000).unwrap(),
            format!("{late}\n{next}")
        );
        assert_eq!(read(&dir, d(0), d(1) - 1).unwrap(), format!("{late}\n"));

        fs::write(dir.join("notes.txt"), "mine").unwrap();
        append(&dir, "{\"t\":2}", d(8)).unwrap();
        let mut left = days(&dir).unwrap();
        left.sort_unstable();
        assert_eq!(left, [20_001, 20_008]);
        clear(&dir).unwrap();
        assert!(days(&dir).unwrap().is_empty() && dir.join("notes.txt").exists());
        fs::remove_dir_all(&dir).unwrap();
    }
}
