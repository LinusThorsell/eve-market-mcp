import { searchScope, time, UserError } from './config.js';

const hubNames = new Map([
  ['jita', '60003760'], ['jita 4-4', '60003760'], ['amarr', '60008494'], ['dodixie', '60011866'],
  ['rens', '60004588'], ['hek', '60005686'],
]);

function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      row[j] = Math.min(row[j - 1] + 1, prev[j] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

export class Universe {
  constructor(esi, sso, staticData) {
    this.esi = esi;
    this.sso = sso;
    this.staticData = staticData;
  }

  async get(path, fallback = time.day) {
    const row = await this.esi.read(path, {}, { fallback });
    return this.esi.snapshot(row, row.body);
  }

  async names(ids) {
    if (!ids.length) return [];
    const row = await this.esi.read('/universe/names/', {}, { post: [...new Set(ids)].sort((a, b) => a - b), fallback: time.day });
    return row.body;
  }

  async itemNames(ids) {
    try {
      const rows = await this.names(ids);
      return { names: new Map(rows.filter(({ category }) => category === 'inventory_type').map(({ id, name }) => [id, name])), error: null };
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      return { names: new Map(), error: error.message };
    }
  }

  async withItemNames(rows) {
    const { names, error } = await this.itemNames(rows.map(({ type_id }) => type_id));
    return { rows: rows.map((row) => ({ ...row, item_name: names.get(row.type_id) ?? null })), error };
  }

  async resolve({ name, names, fuzzy = false, limit = 8, character_id }) {
    const queries = [...new Set(names || [name])].sort((a, b) => a.localeCompare(b));
    const entry = await this.esi.read('/universe/ids/', {}, { post: queries, fallback: time.day });
    const { freshness } = this.esi.snapshot(entry, null);
    const { inventory_types = [], regions = [], stations = [], systems = [] } = entry.body;
    const result = { inventory_types, regions, stations, systems, freshness };
    if (name) result.name = name;
    else result.names = queries;
    if (!fuzzy) return result;

    const exact = new Set([inventory_types, regions, stations, systems].flat().map((row) => row.name.toLowerCase()));
    result.suggestions = Object.create(null);
    for (const query of queries.filter((value) => !exact.has(value.toLowerCase()))) {
      result.suggestions[query] = await this.search(query, limit, character_id);
    }
    return result;
  }

  async search(query, limit, characterId) {
    const character = this.sso.session(searchScope, characterId);
    const options = { characterId: character.id, requiredScope: searchScope, fallback: time.day };
    const terms = [query, query.slice(0, Math.ceil(query.length * 0.6)), query.slice(-Math.ceil(query.length * 0.6))];
    for (const term of new Set(terms.filter((part) => part.length >= 3))) {
      const { body } = await this.esi.read(`/characters/${character.id}/search/`, {
        categories: 'inventory_type,station,region,solar_system', search: term, strict: false,
      }, options);
      const candidates = Object.values(body).flat().slice(0, 60);
      if (!candidates.length) continue;
      const results = await this.names(candidates);
      const needle = query.toLowerCase();
      return results.map((item) => {
        const label = item.name.toLowerCase();
        return { item, score: label.includes(needle) ? 0 : editDistance(needle, label) };
      }).sort((a, b) => a.score - b.score || a.item.name.localeCompare(b.item.name)).slice(0, limit).map(({ item }) => item);
    }
    return [];
  }

  async station(value) {
    const raw = String(value).trim();
    const hub = hubNames.get(raw.toLowerCase());
    let id = hub || (/^6\d{7}$/.test(raw) ? raw : null);
    if (!id) {
      const matches = await this.resolve({ name: raw });
      if (matches.stations.length !== 1) throw new UserError('Provide an exact NPC station name or an NPC station ID.');
      id = String(matches.stations[0].id);
    }
    const station = await this.staticData.read('npcStations', Number(id));
    const { solarSystemID: systemId, ownerID: ownerId } = station.body;
    const system = await this.staticData.read('mapSolarSystems', systemId);
    const owner = await this.staticData.read('npcCorporations', ownerId);
    if (!Number.isInteger(system.body.regionID)) throw new UserError('CCP static data did not include the station’s region.');
    let name = station.body.name?.en ?? (typeof station.body.name === 'string' ? station.body.name : null);
    if (!name) {
      try {
        name = (await this.names([Number(id)])).find((row) => row.id === Number(id) && row.category === 'station')?.name;
      } catch (error) {
        if (!(error instanceof UserError)) throw error;
      }
    }
    return { location_id: id, name: name ?? id, system_id: systemId, region_id: system.body.regionID,
      corporation_id: ownerId, faction_id: owner.body.factionID ?? system.body.factionID ?? null,
      static_data_freshness: this.esi.snapshot(station, null).freshness };
  }

  async route(origin, destination, preference = 'Shorter') {
    if (origin === destination) return { systems: [origin], jumps: 0, source: 'same_system', freshness: null };
    let entry;
    try {
      entry = await this.esi.read(`/route/${origin}/${destination}`, {}, {
        post: { preference, security_penalty: 50 }, fallback: time.day,
      });
    } catch (error) {
      if (error.code !== 'ESI_NOT_FOUND' && error.context?.http_status !== 404 &&
          !(error instanceof UserError && error.message.startsWith('ESI found no resource'))) throw error;
      throw new UserError('ESI could not find a route between these systems.', { code: 'ROUTE_UNREACHABLE', context: { origin_id: origin, destination_id: destination } });
    }
    const systems = entry.body?.route;
    if (Array.isArray(systems) && !systems.length) throw new UserError('ESI returned an empty route between these systems.',
      { code: 'ROUTE_UNREACHABLE', context: { origin_id: origin, destination_id: destination } });
    if (!Array.isArray(systems) || systems[0] !== origin || systems.at(-1) !== destination || !systems.every(Number.isSafeInteger)) {
      throw new UserError('ESI did not return the expected route.', { code: 'ESI_PARSE_ERROR', context: { origin_id: origin, destination_id: destination } });
    }
    return { systems, jumps: systems.length - 1, source: 'ESI', freshness: this.esi.snapshot(entry, null).freshness };
  }

  async routeDetails(origin, destination, preference) {
    const route = await this.route(origin, destination, preference);
    const details = [];
    for (let offset = 0; offset < route.systems.length; offset += 8) {
      const batch = await Promise.all(route.systems.slice(offset, offset + 8).map(async (system_id) => {
        try {
          const entry = await this.staticData.read('mapSolarSystems', system_id, { allowMissing: true });
          return { system_id, name: entry?.body.name?.en ?? null, security_status: entry?.body.securityStatus ?? null };
        } catch (error) {
          if (!(error instanceof UserError)) throw error;
          return { system_id, name: null, security_status: null };
        }
      }));
      details.push(...batch);
      if (batch.every((row) => row.name === null)) break;
    }
    return { ...route, system_details: route.systems.map((system_id, index) => details[index] ?? { system_id, name: null, security_status: null }),
      system_detail_source: 'CCP Static Data', preference };
  }

  async activity(systemId) {
    const jumps = await this.get('/universe/system_jumps/', time.hour);
    const kills = await this.get('/universe/system_kills/', time.hour);
    return { system_id: systemId,
      jumps: jumps.data.find((row) => row.system_id === systemId) ?? null,
      kills: kills.data.find((row) => row.system_id === systemId) ?? null,
      jumps_freshness: jumps.freshness, kills_freshness: kills.freshness,
      note: 'ESI totals represent a recent reporting window. A missing row means ESI provided no row for this system.' };
  }

  async itemType(typeId) {
    const entry = await this.staticData.read('types', typeId);
    const type = entry.body;
    return { type_id: typeId, name: type.name?.en ?? null, description: type.description?.en ?? null,
      group_id: type.groupID, market_group_id: type.marketGroupID ?? null, volume: type.volume ?? null,
      packaged_volume: type.packagedVolume ?? null, mass: type.mass ?? null, radius: type.radius ?? null,
      capacity: type.capacity ?? null, portion_size: type.portionSize ?? null, published: type.published,
      graphic_id: type.graphicID ?? null, icon_id: type.iconID ?? null,
      freshness: this.esi.snapshot(entry, null).freshness };
  }

  async itemInfo(typeId) {
    const type = await this.itemType(typeId);
    const { body: group } = await this.staticData.read('groups', type.group_id);
    const { body: category } = await this.staticData.read('categories', group.categoryID);
    const marketGroup = type.market_group_id ? (await this.staticData.read('marketGroups', type.market_group_id, { allowMissing: true }))?.body : null;
    const dogma = (await this.staticData.read('typeDogma', typeId, { allowMissing: true }))?.body;
    return { ...type, source: 'CCP Static Data', group_name: group.name?.en ?? null,
      category_id: group.categoryID, category_name: category.name?.en ?? null, market_group_name: marketGroup?.name?.en ?? null,
      dogma_attributes: dogma?.dogmaAttributes?.map(({ attributeID, value }) => ({ attribute_id: attributeID, value })) ?? [],
      dogma_effects: dogma?.dogmaEffects?.map(({ effectID, isDefault }) => ({ effect_id: effectID, is_default: isDefault })) ?? [] };
  }
}
