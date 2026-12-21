use std::sync::{Arc, Mutex, MutexGuard};

use napi::bindgen_prelude::AsyncTask;
use napi::{Env, JsObject, JsString, Task};
use napi_derive::napi;
use tenon_engine::knowledge::vault_index::{Hit, Index, Refresh};

use crate::wiki::{string, units};

#[napi]
pub struct VaultIndex {
    inner: Arc<Mutex<Index>>,
}

fn locked(index: &Mutex<Index>) -> MutexGuard<'_, Index> {
    index
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn strings(env: &Env, values: &[Vec<u16>]) -> napi::Result<JsObject> {
    let mut array = env.create_array_with_length(values.len())?;
    for (at, value) in values.iter().enumerate() {
        array.set_element(at as u32, string(env, value)?)?;
    }
    Ok(array)
}

fn hits(env: &Env, found: Vec<Hit>) -> napi::Result<JsObject> {
    let mut array = env.create_array_with_length(found.len())?;
    for (at, hit) in found.into_iter().enumerate() {
        let mut item = env.create_object()?;
        item.set_named_property("stamp", env.create_uint32(hit.stamp)?)?;
        item.set_named_property("snippet", string(env, &hit.snippet)?)?;
        array.set_element(at as u32, item)?;
    }
    Ok(array)
}

#[napi]
impl VaultIndex {
    #[napi(constructor)]
    pub fn new(directory: String) -> Self {
        VaultIndex {
            inner: Arc::new(Mutex::new(Index::new(&directory))),
        }
    }

    #[napi(ts_return_type = "string[]")]
    pub fn folders(&self, env: Env) -> napi::Result<JsObject> {
        strings(&env, &locked(&self.inner).folders())
    }

    #[napi(ts_return_type = "Promise<VaultRefresh>")]
    pub fn refresh(&self, owners: Vec<JsString>) -> napi::Result<AsyncTask<RefreshTask>> {
        let flat = owners
            .into_iter()
            .map(units)
            .collect::<napi::Result<Vec<_>>>()?;
        let owners = flat
            .chunks_exact(2)
            .map(|pair| (pair[0].clone(), pair[1].clone()))
            .collect();
        Ok(AsyncTask::new(RefreshTask {
            index: self.inner.clone(),
            owners,
        }))
    }

    #[napi]
    pub fn commit(
        &self,
        stamps: Vec<u32>,
        titles: Vec<JsString>,
        order: Vec<u32>,
    ) -> napi::Result<()> {
        let titles = titles
            .into_iter()
            .map(units)
            .collect::<napi::Result<Vec<_>>>()?;
        locked(&self.inner).commit(stamps.into_iter().zip(titles).collect(), order);
        Ok(())
    }

    #[napi]
    pub fn list(&self, project: Option<JsString>, query: JsString) -> napi::Result<Vec<u32>> {
        let project = project.map(units).transpose()?;
        Ok(locked(&self.inner).list(project.as_deref(), &units(query)?))
    }

    #[napi(ts_return_type = "{ stamp: number; snippet: string }[]")]
    pub fn search(&self, env: Env, needle: JsString, limit: u32) -> napi::Result<JsObject> {
        let found = locked(&self.inner).search(&units(needle)?, limit as usize);
        hits(&env, found)
    }

    #[napi(ts_return_type = "{ stamp: number; snippet: string }[]")]
    pub fn backlinks(
        &self,
        env: Env,
        keys: Vec<JsString>,
        exclude: JsString,
    ) -> napi::Result<JsObject> {
        let keys = keys
            .into_iter()
            .map(units)
            .collect::<napi::Result<Vec<_>>>()?;
        let found = locked(&self.inner).linking(&keys, &units(exclude)?);
        hits(&env, found)
    }

    #[napi]
    pub fn forget(&self, path: JsString) -> napi::Result<()> {
        locked(&self.inner).forget(&units(path)?);
        Ok(())
    }
}

pub struct RefreshTask {
    index: Arc<Mutex<Index>>,
    owners: Vec<(Vec<u16>, Vec<u16>)>,
}

impl Task for RefreshTask {
    type Output = Refresh;
    type JsValue = JsObject;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(locked(&self.index).refresh(&self.owners))
    }

    fn resolve(&mut self, env: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        let mut result = env.create_object()?;
        result.set_named_property("changed", env.get_boolean(output.changed)?)?;
        let mut live = env.create_array_with_length(output.live.len())?;
        for (at, stamp) in output.live.iter().enumerate() {
            live.set_element(at as u32, env.create_uint32(*stamp)?)?;
        }
        result.set_named_property("live", live)?;
        let mut fresh = env.create_array_with_length(output.fresh.len())?;
        for (at, page) in output.fresh.iter().enumerate() {
            let mut item = env.create_object()?;
            item.set_named_property("stamp", env.create_uint32(page.stamp)?)?;
            item.set_named_property("path", string(&env, &page.path)?)?;
            item.set_named_property("data", env.create_string(&page.data)?)?;
            item.set_named_property("bodyTitle", string(&env, &page.body_title)?)?;
            fresh.set_element(at as u32, item)?;
        }
        result.set_named_property("fresh", fresh)?;
        let mut skipped = env.create_array_with_length(output.skipped.len())?;
        for (at, (path, skip)) in output.skipped.iter().enumerate() {
            let mut item = env.create_object()?;
            item.set_named_property("path", string(&env, path)?)?;
            item.set_named_property("error", env.create_string(skip.tag())?)?;
            skipped.set_element(at as u32, item)?;
        }
        result.set_named_property("skipped", skipped)?;
        Ok(result)
    }
}
