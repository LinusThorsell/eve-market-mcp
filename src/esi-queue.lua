local key = KEYS[1]
local operation, id = ARGV[1], ARGV[2]
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local saved = redis.call('GET', key)
-- Drain requests that could still be in flight when a memory-only server restarts.
local state = saved and cjson.decode(saved) or { queue = {}, active = {}, global_at = now + 8000, history_at = 0 }

local function unexpired(entries)
  local result = {}
  for _, entry in ipairs(entries) do
    if entry.expires > now then table.insert(result, entry) end
  end
  return result
end

local function save()
  -- Keep the scheduler outside the cache eviction policy.
  redis.call('SET', key, cjson.encode(state))
end

if operation == 'pace' then return { state.global_at, state.history_at } end

state.queue = unexpired(state.queue)
state.active = unexpired(state.active)

if operation == 'enqueue' then
  table.insert(state.queue, { id = id, request = ARGV[3], background = ARGV[4] == '1',
    history = ARGV[5] == '1', regional = ARGV[6] == '1', queued = now, expires = now + tonumber(ARGV[7]) })
  save()
  return 1
end

if operation == 'status' then
  local foreground, background, regional, activeBackground = 0, 0, 0, 0
  for _, entry in ipairs(state.queue) do
    if entry.background then background = background + 1 else foreground = foreground + 1 end
    if entry.regional then regional = regional + 1 end
  end
  for _, entry in ipairs(state.active) do
    if entry.background then activeBackground = activeBackground + 1 end
  end
  return { foreground, background, #state.active - activeBackground, activeBackground, regional,
    state.queue[1] and state.queue[1].queued or 0 }
end

if operation == 'validate' then
  for _, entry in ipairs(state.active) do
    if entry.id == id then return 1 end
  end
  return 0
end

if operation == 'claim' then
  local queued = false
  for _, entry in ipairs(state.queue) do
    if entry.id == id then queued = true; break end
  end
  if not queued then return -1 end
  if now < state.global_at or #state.active >= tonumber(ARGV[3]) then return 0 end
  local activeRequests, activeBackground = {}, 0
  for _, entry in ipairs(state.active) do
    activeRequests[entry.request] = true
    if entry.background then activeBackground = activeBackground + 1 end
  end
  local nextIndex, priority
  for i, entry in ipairs(state.queue) do
    if not activeRequests[entry.request]
      and (not entry.history or now >= state.history_at)
      and (not entry.background or activeBackground < tonumber(ARGV[4])) then
      local rank = (entry.background and 2 or 0) + (entry.regional and 0 or 1)
      if not priority or rank < priority then nextIndex, priority = i, rank end
    end
  end
  if not nextIndex or state.queue[nextIndex].id ~= id then return 0 end
  local next = table.remove(state.queue, nextIndex)
  table.insert(state.active, { id = id, request = next.request, background = next.background, expires = now + 30000 })
  state.global_at = now + tonumber(ARGV[5])
  if next.history then state.history_at = now + 1000 end
  save()
  return 1
end

local entries = operation == 'release' and state.active or state.queue
for i, entry in ipairs(entries) do
  if entry.id == id then
    if operation == 'promote' then entry.background = false else table.remove(entries, i) end
    save()
    break
  end
end
return 1
