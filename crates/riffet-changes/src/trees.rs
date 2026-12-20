use crate::store::{hash, Entry, FilePair, Objects, Tree, Updates};
use crate::{Error, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashSet};

// These values define the canonical v2 encoding, not runtime tuning knobs.
const FLAT_ENTRIES: usize = 512;
const INDEX_TAG: u32 = 2;

type Pages = BTreeMap<u8, Page>;

#[derive(Deserialize, Eq, PartialEq, Serialize)]
struct Page {
    hash: String,
    entries: usize,
}

enum Directory {
    Flat(Tree),
    Chunked(Pages),
}

fn bucket(name: &str) -> u8 {
    Sha256::digest(name.as_bytes())[0]
}

fn corrupt(message: impl Into<String>) -> Error {
    Error::new("OBJECT_CORRUPT", message)
}

fn flat_tree(bytes: &[u8]) -> Result<Tree> {
    let tree: Tree = serde_json::from_slice(bytes).map_err(|error| corrupt(error.to_string()))?;
    if tree
        .keys()
        .any(|name| name.contains('/') || !crate::scope::safe_relative(name))
    {
        return Err(corrupt("A stored tree contains an invalid path"));
    }
    Ok(tree)
}

fn entry(hash: String, count: usize) -> Entry {
    Entry {
        hash,
        mode: "040000".into(),
        size: count,
        binary: false,
    }
}

impl Objects {
    fn read_directory(&self, root: Option<&str>) -> Result<Directory> {
        let Some(root) = root else {
            return Ok(Directory::Flat(Tree::new()));
        };
        let bytes = self.read(root)?;
        if bytes.first() != Some(&b'[') {
            return Ok(Directory::Flat(flat_tree(&bytes)?));
        }
        let (tag, pages): (u32, Pages) =
            serde_json::from_slice(&bytes).map_err(|error| corrupt(error.to_string()))?;
        let count = pages.values().try_fold(0usize, |count, page| {
            (page.entries > 0)
                .then_some(())
                .and_then(|_| count.checked_add(page.entries))
        });
        if tag != INDEX_TAG || count.is_none_or(|count| count <= FLAT_ENTRIES) {
            return Err(corrupt("A stored directory index is invalid"));
        }
        Ok(Directory::Chunked(pages))
    }

    fn read_page(&self, id: u8, page: &Page) -> Result<Tree> {
        let tree = flat_tree(&self.read(&page.hash)?)?;
        if tree.len() != page.entries || tree.keys().any(|name| bucket(name) != id) {
            return Err(corrupt("A stored directory page does not match its index"));
        }
        Ok(tree)
    }

    fn expand(&self, directory: Directory) -> Result<Tree> {
        match directory {
            Directory::Flat(tree) => Ok(tree),
            Directory::Chunked(pages) => {
                let mut tree = Tree::new();
                for (id, page) in pages {
                    tree.extend(self.read_page(id, &page)?);
                }
                Ok(tree)
            }
        }
    }

    pub fn read_tree(&self, root: &str) -> Result<Tree> {
        self.expand(self.read_directory(Some(root))?)
    }

    fn encode_tree(&self, tree: &Tree, persist: bool) -> Result<Entry> {
        let bytes = serde_json::to_vec(tree)?;
        let id = if persist {
            self.put(&bytes)?
        } else {
            hash(&bytes)
        };
        Ok(entry(id, tree.len()))
    }

    fn encode_index(&self, pages: &Pages, size: usize, persist: bool) -> Result<Entry> {
        let bytes = serde_json::to_vec(&(INDEX_TAG, pages))?;
        let id = if persist {
            let id = self.put(&bytes)?;
            self.mark_chunked();
            id
        } else {
            hash(&bytes)
        };
        Ok(entry(id, size))
    }

    fn write_page(&self, tree: &Tree, persist: bool) -> Result<Page> {
        let data = self.encode_tree(tree, persist)?;
        Ok(Page {
            hash: data.hash,
            entries: data.size,
        })
    }

    pub fn update_tree(
        &self,
        root: Option<&str>,
        updates: &Updates,
        persist: bool,
    ) -> Result<String> {
        if let Some(root) = root.filter(|_| updates.is_empty()) {
            return Ok(root.to_owned());
        }
        Ok(self
            .update_directory(
                root,
                updates
                    .iter()
                    .map(|(path, value)| (path.as_str(), value))
                    .collect(),
                persist,
            )?
            .hash)
    }

    fn update_directory(
        &self,
        root: Option<&str>,
        updates: Vec<(&str, &Option<Entry>)>,
        persist: bool,
    ) -> Result<Entry> {
        match self.read_directory(root)? {
            Directory::Flat(mut tree) => {
                let changed = self.apply_entries(&mut tree, updates, persist)?;
                if let Some(root) = root.filter(|_| !changed) {
                    return Ok(entry(root.into(), tree.len()));
                }
                if tree.len() <= FLAT_ENTRIES {
                    return self.encode_tree(&tree, persist);
                }
                let size = tree.len();
                let mut pages = BTreeMap::<u8, Tree>::new();
                for (name, value) in tree {
                    pages.entry(bucket(&name)).or_default().insert(name, value);
                }
                let pages = pages
                    .into_iter()
                    .map(|(id, tree)| Ok((id, self.write_page(&tree, persist)?)))
                    .collect::<Result<Pages>>()?;
                self.encode_index(&pages, size, persist)
            }
            Directory::Chunked(mut pages) => {
                let mut pending = BTreeMap::<u8, Vec<_>>::new();
                for (path, value) in updates {
                    let name = path.split('/').next().expect("entry path is nonempty");
                    pending.entry(bucket(name)).or_default().push((path, value));
                }
                let mut changed_pages = BTreeMap::<u8, Tree>::new();
                let mut size = pages.values().map(|page| page.entries).sum::<usize>();
                for (id, updates) in pending {
                    let previous = pages.get(&id);
                    let mut tree = previous
                        .map(|page| self.read_page(id, page))
                        .transpose()?
                        .unwrap_or_default();
                    if self.apply_entries(&mut tree, updates, persist)? {
                        size -= previous.map_or(0, |page| page.entries);
                        size += tree.len();
                        changed_pages.insert(id, tree);
                    }
                }
                if changed_pages.is_empty() {
                    return Ok(entry(root.expect("chunked tree has a root").into(), size));
                }
                if size <= FLAT_ENTRIES {
                    let mut tree = Tree::new();
                    for (id, page) in pages {
                        if !changed_pages.contains_key(&id) {
                            tree.extend(self.read_page(id, &page)?);
                        }
                    }
                    tree.extend(changed_pages.into_values().flatten());
                    return self.encode_tree(&tree, persist);
                }
                for (id, tree) in changed_pages {
                    if tree.is_empty() {
                        pages.remove(&id);
                    } else {
                        pages.insert(id, self.write_page(&tree, persist)?);
                    }
                }
                self.encode_index(&pages, size, persist)
            }
        }
    }

    fn apply_entries(
        &self,
        tree: &mut Tree,
        updates: Vec<(&str, &Option<Entry>)>,
        persist: bool,
    ) -> Result<bool> {
        let mut changed = false;
        let mut children = BTreeMap::<&str, Vec<_>>::new();
        for (path, value) in updates {
            if let Some((name, rest)) = path.split_once('/') {
                children.entry(name).or_default().push((rest, value));
            } else if tree.get(path) != value.as_ref() {
                changed = true;
                if let Some(value) = value {
                    tree.insert(path.into(), value.clone());
                } else {
                    tree.remove(path);
                }
            }
        }
        for (name, updates) in children {
            let previous = tree.get(name).filter(|entry| entry.is_dir());
            let next =
                self.update_directory(previous.map(|entry| entry.hash.as_str()), updates, persist)?;
            if next.size == 0 {
                if previous.is_some() {
                    tree.remove(name);
                    changed = true;
                }
            } else if previous != Some(&next) {
                tree.insert(name.into(), next);
                changed = true;
            }
        }
        Ok(changed)
    }

    /// Recompute the canonical tree and accept logically identical legacy layouts.
    pub fn measure_tree(&self, expected: &str, updates: &Updates) -> Result<String> {
        let candidate = self.update_tree(None, updates, false)?;
        if candidate == expected {
            return Ok(candidate);
        }
        let mut visited = 0;
        if self.matches_tree(expected, "", updates, &mut visited)? && visited == updates.len() {
            Ok(expected.into())
        } else {
            Ok(candidate)
        }
    }

    fn matches_tree(
        &self,
        root: &str,
        prefix: &str,
        updates: &Updates,
        visited: &mut usize,
    ) -> Result<bool> {
        for (name, value) in self.read_tree(root)? {
            let path = format!("{prefix}{name}");
            if value.is_dir() {
                if !self.matches_tree(&value.hash, &format!("{path}/"), updates, visited)? {
                    return Ok(false);
                }
            } else {
                *visited += 1;
                if updates.get(&path) != Some(&Some(value)) {
                    return Ok(false);
                }
            }
        }
        Ok(true)
    }

    pub fn entry(&self, root: Option<&str>, path: &str) -> Result<Option<Entry>> {
        let Some(root) = root else {
            return Ok(None);
        };
        let mut current = root.to_owned();
        let mut components = path.split('/').peekable();
        while let Some(name) = components.next() {
            let found = match self.read_directory(Some(&current))? {
                Directory::Flat(mut tree) => tree.remove(name),
                Directory::Chunked(pages) => {
                    let id = bucket(name);
                    pages
                        .get(&id)
                        .map(|page| self.read_page(id, page))
                        .transpose()?
                        .and_then(|mut tree| tree.remove(name))
                }
            };
            let Some(found) = found else {
                return Ok(None);
            };
            if components.peek().is_none() {
                return Ok((!found.is_dir()).then_some(found));
            }
            if !found.is_dir() {
                return Ok(None);
            }
            current = found.hash;
        }
        Ok(None)
    }

    pub fn page_entries(&self, root: &str, paths: &[String]) -> Result<Vec<Entry>> {
        let mut found = vec![None; paths.len()];
        self.collect_entries(
            root,
            paths
                .iter()
                .enumerate()
                .map(|(index, path)| (index, path.as_str()))
                .collect(),
            &mut found,
        )?;
        found
            .into_iter()
            .map(|item| {
                item.ok_or_else(|| corrupt("An indexed initial path is missing from its snapshot"))
            })
            .collect()
    }

    fn collect_entries(
        &self,
        root: &str,
        paths: Vec<(usize, &str)>,
        found: &mut [Option<Entry>],
    ) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut groups = BTreeMap::<&str, Vec<_>>::new();
        for (index, path) in paths {
            let (name, rest) = path
                .split_once('/')
                .map_or((path, None), |(name, rest)| (name, Some(rest)));
            groups.entry(name).or_default().push((index, rest));
        }
        let mut selected = match self.read_directory(Some(root))? {
            Directory::Flat(tree) => tree,
            Directory::Chunked(pages) => {
                let mut buckets = BTreeMap::<u8, Vec<&str>>::new();
                for name in groups.keys().copied() {
                    buckets.entry(bucket(name)).or_default().push(name);
                }
                let mut selected = Tree::new();
                for (id, names) in buckets {
                    if let Some(page) = pages.get(&id) {
                        let mut tree = self.read_page(id, page)?;
                        for name in names {
                            if let Some(value) = tree.remove(name) {
                                selected.insert(name.into(), value);
                            }
                        }
                    }
                }
                selected
            }
        };
        for (name, paths) in groups {
            let Some(value) = selected.remove(name) else {
                continue;
            };
            if value.is_dir() {
                let next = paths
                    .into_iter()
                    .filter_map(|(index, path)| path.map(|path| (index, path)))
                    .collect();
                self.collect_entries(&value.hash, next, found)?;
            } else {
                for (index, rest) in paths {
                    if rest.is_none() {
                        found[index] = Some(value.clone());
                    }
                }
            }
        }
        Ok(())
    }

    pub fn changes(
        &self,
        from: Option<&str>,
        to: Option<&str>,
    ) -> Result<BTreeMap<String, FilePair>> {
        let mut changes = BTreeMap::new();
        self.diff_directory(from, to, "", &mut changes)?;
        Ok(changes)
    }

    fn diff_directory(
        &self,
        from: Option<&str>,
        to: Option<&str>,
        prefix: &str,
        changes: &mut BTreeMap<String, FilePair>,
    ) -> Result<()> {
        if from == to {
            return Ok(());
        }
        let from = self.read_directory(from)?;
        let to = self.read_directory(to)?;
        if let (Directory::Chunked(before), Directory::Chunked(after)) = (&from, &to) {
            let ids: BTreeSet<_> = before.keys().chain(after.keys()).copied().collect();
            for id in ids {
                let left = before.get(&id);
                let right = after.get(&id);
                if left != right {
                    let left = left
                        .map(|page| self.read_page(id, page))
                        .transpose()?
                        .unwrap_or_default();
                    let right = right
                        .map(|page| self.read_page(id, page))
                        .transpose()?
                        .unwrap_or_default();
                    self.diff_entries(left, right, prefix, changes)?;
                }
            }
            return Ok(());
        }
        self.diff_entries(self.expand(from)?, self.expand(to)?, prefix, changes)
    }

    fn diff_entries(
        &self,
        before: Tree,
        after: Tree,
        prefix: &str,
        changes: &mut BTreeMap<String, FilePair>,
    ) -> Result<()> {
        let mut before = before.into_iter().peekable();
        let mut after = after.into_iter().peekable();
        loop {
            let order = match (before.peek(), after.peek()) {
                (Some((a, _)), Some((b, _))) => a.cmp(b),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => break,
            };
            let (name, a, b) = match order {
                Ordering::Less => {
                    let (name, value) = before.next().expect("peeked entry");
                    (name, Some(value), None)
                }
                Ordering::Greater => {
                    let (name, value) = after.next().expect("peeked entry");
                    (name, None, Some(value))
                }
                Ordering::Equal => {
                    let (name, a) = before.next().expect("peeked entry");
                    let (_, b) = after.next().expect("peeked entry");
                    (name, Some(a), Some(b))
                }
            };
            if a == b {
                continue;
            }
            let path = format!("{prefix}{name}");
            let a_dir = a.as_ref().filter(|entry| entry.is_dir());
            let b_dir = b.as_ref().filter(|entry| entry.is_dir());
            if a_dir.is_some() || b_dir.is_some() {
                self.diff_directory(
                    a_dir.map(|entry| entry.hash.as_str()),
                    b_dir.map(|entry| entry.hash.as_str()),
                    &format!("{path}/"),
                    changes,
                )?;
            }
            let a_file = a.filter(|entry| !entry.is_dir());
            let b_file = b.filter(|entry| !entry.is_dir());
            if a_file.is_some() || b_file.is_some() {
                changes.insert(path, (a_file, b_file));
            }
        }
        Ok(())
    }

    pub fn mark_tree(
        &self,
        digest: &str,
        marked: &mut HashSet<String>,
        trees: &mut HashSet<String>,
        verify_contents: bool,
    ) -> Result<()> {
        if trees.contains(digest) {
            return Ok(());
        }
        match self.read_directory(Some(digest))? {
            Directory::Flat(tree) => self.mark_entries(tree, marked, trees, verify_contents)?,
            Directory::Chunked(pages) => {
                for (id, page) in pages {
                    let key = format!("page:{id}:{}:{}", page.entries, page.hash);
                    if !trees.contains(&key) {
                        self.mark_entries(
                            self.read_page(id, &page)?,
                            marked,
                            trees,
                            verify_contents,
                        )?;
                        trees.insert(key);
                        marked.insert(page.hash);
                    }
                }
            }
        }
        marked.insert(digest.to_owned());
        trees.insert(digest.to_owned());
        Ok(())
    }

    fn mark_entries(
        &self,
        values: Tree,
        marked: &mut HashSet<String>,
        trees: &mut HashSet<String>,
        verify_contents: bool,
    ) -> Result<()> {
        for value in values.into_values() {
            if value.is_dir() {
                self.mark_tree(&value.hash, marked, trees, verify_contents)?;
            } else if !marked.contains(&value.hash) {
                if verify_contents {
                    self.read(&value.hash)?;
                }
                marked.insert(value.hash);
            }
        }
        Ok(())
    }
}
