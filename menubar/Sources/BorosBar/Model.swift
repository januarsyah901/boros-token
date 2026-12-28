import Foundation
import Observation

struct Sample: Identifiable {
    let id = UUID()
    let time: Date
    let inRate: Double
    let outRate: Double
}

struct AgentDay: Identifiable {
    var id: String { agent }
    let agent: String
    let tokens: Double
    let cost: Double
}

/// Canonical provider filter persisted under `UserDefaults["selectedProvider"]`.
enum ProviderFilter: Equatable, Hashable {
    static let defaultsKey = "selectedProvider"
    static let autoRaw = "auto"

    case auto
    case provider(Provider)
    case custom(String)

    init(rawValue: String) {
        let trimmed = rawValue.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if trimmed.isEmpty || trimmed == Self.autoRaw {
            self = .auto
            return
        }
        let mapped = Provider(raw: trimmed)
        if mapped != .other {
            self = .provider(mapped)
        } else {
            self = .custom(trimmed)
        }
    }

    var rawValue: String {
        switch self {
        case .auto: return Self.autoRaw
        case let .provider(p): return p.rawValue
        case let .custom(s): return s
        }
    }

    var label: String {
        switch self {
        case .auto: return "Latest (Auto)"
        case let .provider(p): return p.menuLabel
        case let .custom(s): return AgentNames.label(s)
        }
    }

    func matches(rawAgent: String) -> Bool {
        let lower = rawAgent.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch self {
        case .auto:
            return true
        case let .provider(p):
            return Provider(raw: lower) == p
        case let .custom(s):
            return lower == s
        }
    }
}

/// Pure, testable selector for picking the active session dict from `/api/state`.
enum StateSelector {
    static let activeTieBreakWindow: TimeInterval = 2.0

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoWhole: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    static func parseTimestamp(_ value: Any?) -> Date? {
        guard let str = value as? String else { return nil }
        let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        return isoFractional.date(from: trimmed) ?? isoWhole.date(from: trimmed)
    }

    static func rawAgent(from state: [String: Any]) -> String {
        for key in ["source", "agent", "product"] {
            if let val = state[key] as? String {
                let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
                if !trimmed.isEmpty { return trimmed }
            }
        }
        return ""
    }

    static func isActiveState(_ state: [String: Any]) -> Bool {
        let st = ((state["agent_state"] as? String) ?? "").lowercased()
        return st == "working" || st == "tool_use"
    }

    private struct Candidate {
        let key: String
        let rawAgent: String
        let date: Date
        let hasTimestamp: Bool
        let active: Bool
        let state: [String: Any]
    }

    private static func makeCandidate(key: String, state: [String: Any]) -> Candidate {
        let parsed = parseTimestamp(state["_receivedAt"])
        return Candidate(
            key: key,
            rawAgent: rawAgent(from: state),
            date: parsed ?? .distantPast,
            hasTimestamp: parsed != nil,
            active: isActiveState(state),
            state: state
        )
    }

    private static func allCandidates(from root: [String: Any], includeLatestFallbackWhenNonEmpty: Bool) -> [Candidate] {
        var list: [Candidate] = []
        if let dict = root["latestStates"] as? [String: Any] {
            for (key, value) in dict {
                if let state = value as? [String: Any] {
                    list.append(makeCandidate(key: key, state: state))
                }
            }
        }
        if let single = root["latestState"] as? [String: Any],
           list.isEmpty || includeLatestFallbackWhenNonEmpty {
            list.append(makeCandidate(key: "\u{0}latestState", state: single))
        }
        return list
    }

    static func select(from root: [String: Any], filter: ProviderFilter) -> [String: Any]? {
        let pool: [Candidate]
        switch filter {
        case .auto:
            pool = allCandidates(from: root, includeLatestFallbackWhenNonEmpty: false)
        case .provider, .custom:
            pool = allCandidates(from: root, includeLatestFallbackWhenNonEmpty: true)
                .filter { filter.matches(rawAgent: $0.rawAgent) }
        }
        guard !pool.isEmpty else { return nil }

        let newestDate = pool.map(\.date).max() ?? .distantPast
        let cutoff = newestDate == .distantPast
            ? .distantPast
            : newestDate.addingTimeInterval(-activeTieBreakWindow)
        let recent = pool.filter { candidate in
            newestDate == .distantPast ? true : (candidate.hasTimestamp && candidate.date >= cutoff)
        }
        let preferred = recent.filter(\.active)
        let finalists = preferred.isEmpty ? recent : preferred

        let winner = finalists.max { a, b in
            if a.date != b.date { return a.date < b.date }
            return a.key < b.key
        }
        return winner?.state
    }

    static func unknownProviders(in root: [String: Any]) -> [String] {
        var seen = Set<String>()
        for c in allCandidates(from: root, includeLatestFallbackWhenNonEmpty: true) {
            let lower = c.rawAgent.lowercased()
            if !lower.isEmpty, Provider(raw: lower) == .other {
                seen.insert(lower)
            }
        }
        return seen.sorted()
    }

    static func sessionCountsByFilter(in root: [String: Any]) -> [ProviderFilter: Int] {
        var counts: [ProviderFilter: Int] = [:]
        var list: [Candidate] = []
        if let dict = root["latestStates"] as? [String: Any] {
            for (key, value) in dict {
                if let state = value as? [String: Any] {
                    list.append(makeCandidate(key: key, state: state))
                }
            }
        }
        if list.isEmpty, let single = root["latestState"] as? [String: Any] {
            list.append(makeCandidate(key: "\u{0}latestState", state: single))
        }
        for c in list {
            let filter = ProviderFilter(rawValue: c.rawAgent)
            if filter != .auto {
                counts[filter, default: 0] += 1
            }
        }
        return counts
    }
}

/// Pure directional flow state machine with bounded hold and minimum visible burst.
struct FlowTracker {
    static let minBurst: TimeInterval = 1.2

    static func holdDuration(for interval: TimeInterval) -> TimeInterval {
        min(max(interval, 1.5), 3.0)
    }

    private struct Channel {
        var flowing = false
        var rate = 0.0
        var startedAt: Date?
        var holdUntil: Date?
        var maxHoldUntil: Date?

        func nextDate(smoothing: Bool) -> Date? {
            guard flowing else { return nil }
            return smoothing ? (maxHoldUntil ?? holdUntil) : (holdUntil ?? maxHoldUntil)
        }

        mutating func update(active: Bool, rate sampleRate: Double, now: Date, hold: TimeInterval) {
            if active {
                if !flowing { startedAt = now }
                flowing = true
                rate = sampleRate
                let deadline = now.addingTimeInterval(hold)
                holdUntil = deadline
                maxHoldUntil = deadline
            } else if flowing {
                let minEnd = (startedAt ?? now).addingTimeInterval(FlowTracker.minBurst)
                if now >= minEnd {
                    reset()
                } else {
                    holdUntil = min(holdUntil ?? minEnd, minEnd)
                }
            } else {
                rate = 0
            }
        }

        mutating func expire(at now: Date, smoothing: Bool) {
            guard flowing else { return }
            let hitMax = maxHoldUntil.map { now >= $0 } ?? false
            let hitHold = holdUntil.map { now >= $0 } ?? false
            if hitMax || (hitHold && !smoothing) {
                reset()
            }
        }

        mutating func reset() {
            flowing = false
            rate = 0
            startedAt = nil
            holdUntil = nil
            maxHoldUntil = nil
        }
    }

    private var input = Channel()
    private var output = Channel()

    var inputFlowing: Bool { input.flowing }
    var outputFlowing: Bool { output.flowing }
    var inRate: Double { input.rate }
    var outRate: Double { output.rate }
    var isAnyFlowing: Bool { input.flowing || output.flowing }

    func nextExpiry(inputSmoothing: Bool = false, outputSmoothing: Bool = false) -> Date? {
        switch (input.nextDate(smoothing: inputSmoothing), output.nextDate(smoothing: outputSmoothing)) {
        case let (a?, b?): return min(a, b)
        case let (a?, nil): return a
        case let (nil, b?): return b
        case (nil, nil): return nil
        }
    }

    mutating func recordSample(
        inDelta: Double,
        outDelta: Double,
        inRate sampleInRate: Double,
        outRate sampleOutRate: Double,
        interval: TimeInterval,
        now: Date
    ) {
        let hold = Self.holdDuration(for: interval)
        input.update(active: inDelta > 0, rate: sampleInRate, now: now, hold: hold)
        output.update(active: outDelta > 0, rate: sampleOutRate, now: now, hold: hold)
    }

    mutating func expire(at now: Date, inputSmoothing: Bool = false, outputSmoothing: Bool = false) {
        input.expire(at: now, smoothing: inputSmoothing)
        output.expire(at: now, smoothing: outputSmoothing)
    }

    mutating func reset() {
        input.reset()
        output.reset()
    }
}

/// Pure time-based conveyor phase and ease-out settle driver for directional arrows.
struct ArrowFlowMotion: Equatable {
    enum Direction: Double {
        case up = -1.0
        case down = 1.0
    }

    enum Mode: Equatable {
        case idle
        case flowing(anchorTime: TimeInterval, anchorPhase: Double, cycleDuration: TimeInterval)
        case settling(startTime: TimeInterval, startPhase: Double, duration: TimeInterval)
    }

    static let baseCycle: TimeInterval = 0.82
    static let minCycle: TimeInterval = 0.62
    static let minSettleDuration: TimeInterval = 0.16

    private(set) var mode: Mode = .idle

    var isAnimating: Bool {
        if case .idle = mode { return false }
        return true
    }

    static func cycleDuration(for rate: Double) -> TimeInterval {
        guard rate > 0 else { return baseCycle }
        let t = min(max((log10(max(rate, 1)) - 2.0) / 2.3, 0.0), 1.0)
        return baseCycle - t * (baseCycle - minCycle)
    }

    /// Normalized phase in [0, 1). 0 is centered resting state.
    func phase(at now: TimeInterval) -> Double {
        switch mode {
        case .idle:
            return 0.0
        case let .flowing(anchorTime, anchorPhase, cycleDuration):
            let elapsed = max(0.0, now - anchorTime)
            let raw = (anchorPhase + elapsed / max(cycleDuration, 0.01))
                .truncatingRemainder(dividingBy: 1.0)
            return raw < 0 ? raw + 1.0 : raw
        case let .settling(startTime, startPhase, duration):
            let t = min(max((now - startTime) / max(duration, 0.01), 0.0), 1.0)
            if t >= 1.0 { return 0.0 }
            // Cubic ease-out finishes the cycle forward to 1.0 (which wraps to 0.0).
            let eased = 1.0 - pow(1.0 - t, 3.0)
            let p = startPhase + (1.0 - startPhase) * eased
            return p >= 1.0 ? 0.0 : p
        }
    }

    func remainingSettleTime(at now: TimeInterval) -> TimeInterval? {
        guard case let .settling(startTime, _, duration) = mode else { return nil }
        return max(0.0, (startTime + duration) - now)
    }

    mutating func setActive(_ active: Bool, rate: Double, at now: TimeInterval) {
        let cycle = Self.cycleDuration(for: rate)
        if active {
            switch mode {
            case let .flowing(_, _, currentCycle):
                if abs(currentCycle - cycle) > 0.04 {
                    let currentPhase = phase(at: now)
                    mode = .flowing(anchorTime: now, anchorPhase: currentPhase, cycleDuration: cycle)
                }
            case .idle, .settling:
                let currentPhase = phase(at: now)
                mode = .flowing(anchorTime: now, anchorPhase: currentPhase, cycleDuration: cycle)
            }
        } else {
            switch mode {
            case .idle:
                break
            case .flowing:
                let currentPhase = phase(at: now)
                let remaining = currentPhase < 0.001 ? 0.0 : (1.0 - currentPhase)
                if remaining <= 0.001 {
                    mode = .idle
                } else {
                    let settleDuration = max(Self.minSettleDuration, remaining * Self.baseCycle * 1.1)
                    mode = .settling(startTime: now, startPhase: currentPhase, duration: settleDuration)
                }
            case .settling:
                if let rem = remainingSettleTime(at: now), rem <= 0.0 {
                    mode = .idle
                }
            }
        }
    }

    @discardableResult
    mutating func finishSettleIfNeeded(at now: TimeInterval) -> Bool {
        guard case .settling = mode else { return false }
        if (remainingSettleTime(at: now) ?? 0.0) <= 0.0 {
            mode = .idle
            return true
        }
        return false
    }

    mutating func reset() {
        mode = .idle
    }

    /// 1.0 at centered resting position, tapering smoothly to 0.0 at ±travel.
    static func glyphOpacity(offset: Double, travel: Double) -> Double {
        let ratio = min(abs(offset / travel), 1.0)
        return cos(ratio * .pi / 2.0)
    }
}

@MainActor
@Observable
final class BorosModel {
    static let window: TimeInterval = 300
    static let baseURL = "http://localhost:4000"

    // Raw targets
    var online = false
    var hasState = false
    var agentRaw = ""
    var modelName = ""
    var agentState = "idle"
    var totalIn = 0.0
    var totalOut = 0.0
    var percent = 0.0
    var contextSize = 0.0
    var cacheRead = 0.0

    // Smoothed values shown in UI
    var displayIn = 0.0
    var displayOut = 0.0
    var displayRate = 0.0

    // Independent directional flow indicators for menu bar arrows
    var inputFlowing = false
    var outputFlowing = false
    var inRate = 0.0
    var outRate = 0.0
    var inputMotion = ArrowFlowMotion()
    var outputMotion = ArrowFlowMotion()

    var history: [Sample] = []

    // Header snapshot: only refreshed while the menu is open, so the hidden dropdown costs nothing.
    var hIn = 0.0
    var hOut = 0.0
    var hRate = 0.0
    var hHistory: [Sample] = []
    @ObservationIgnored var menuOpen = false
    var today: [AgentDay] = []
    var interval: TimeInterval
    var selectedProvider: ProviderFilter
    private(set) var unknownProviders: [String] = []
    private(set) var providerSessionCounts: [ProviderFilter: Int] = [:]

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private var lastRoot: [String: Any]?
    @ObservationIgnored private var pollTimer: Timer?
    @ObservationIgnored private var smoothTimer: Timer?
    @ObservationIgnored private var flowTimer: Timer?
    @ObservationIgnored private var settleTimer: Timer?
    @ObservationIgnored private var flow = FlowTracker()
    @ObservationIgnored private var inFlight = false
    @ObservationIgnored private var prev: (key: String, time: Date, inT: Double, outT: Double)?
    @ObservationIgnored private let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.timeoutIntervalForRequest = 1.5
        return URLSession(configuration: c)
    }()

    var todayCost: Double { today.reduce(0) { $0 + $1.cost } }
    var agentLabel: String { AgentNames.label(agentRaw) }
    var selectedProviderLabel: String { selectedProvider.label }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let saved = defaults.double(forKey: "interval")
        interval = saved > 0 ? saved : 2
        let savedProvider = defaults.string(forKey: ProviderFilter.defaultsKey) ?? ProviderFilter.autoRaw
        selectedProvider = ProviderFilter(rawValue: savedProvider)
    }

    // MARK: Cheap data — sampled continuously

    func start() {
        schedulePoll()
        Task { await fetchToday() }
    }

    func setInterval(_ s: TimeInterval) {
        interval = s
        defaults.set(s, forKey: "interval")
        schedulePoll()
    }

    func setSelectedProvider(_ filter: ProviderFilter) {
        selectedProvider = filter
        defaults.set(filter.rawValue, forKey: ProviderFilter.defaultsKey)

        smoothTimer?.invalidate()
        smoothTimer = nil
        history = []
        prev = nil
        displayRate = 0
        resetFlow(immediate: true)

        if online, let root = lastRoot {
            applyRoot(root, snapDisplayValues: true)
        } else {
            clearStateForMissingSelection()
        }

        Task { await poll() }
    }

    private func schedulePoll() {
        pollTimer?.invalidate()
        let t = Timer(timeInterval: interval, repeats: true) { [weak self] _ in
            Task { @MainActor in await self?.poll() }
        }
        t.tolerance = interval * 0.2
        RunLoop.main.add(t, forMode: .common)   // keep ticking while the menu is open
        pollTimer = t
        Task { await poll() }
    }

    private func getJSON(_ path: String) async -> Any? {
        guard let url = URL(string: Self.baseURL + path),
              let (data, resp) = try? await session.data(from: url),
              (resp as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return try? JSONSerialization.jsonObject(with: data)
    }

    func poll() async {
        guard !inFlight else { return }
        inFlight = true
        defer { inFlight = false }

        guard let root = await getJSON("/api/state") as? [String: Any] else {
            online = false; hasState = false; displayRate = 0; prev = nil
            resetFlow(immediate: true)
            return
        }
        online = true
        lastRoot = root
        unknownProviders = StateSelector.unknownProviders(in: root)
        providerSessionCounts = StateSelector.sessionCountsByFilter(in: root)
        applyRoot(root, snapDisplayValues: false)
    }

    private func clearStateForMissingSelection() {
        smoothTimer?.invalidate()
        smoothTimer = nil
        hasState = false
        agentRaw = ""
        modelName = ""
        agentState = "idle"
        totalIn = 0
        totalOut = 0
        displayIn = 0
        displayOut = 0
        displayRate = 0
        percent = 0
        contextSize = 0
        cacheRead = 0
        history = []
        prev = nil
        resetFlow(immediate: true)
        if menuOpen { syncHeader() }
    }

    func applyRoot(_ root: [String: Any], snapDisplayValues: Bool) {
        guard let s = StateSelector.select(from: root, filter: selectedProvider) else {
            clearStateForMissingSelection()
            return
        }
        hasState = true

        let cw = s["context_window"] as? [String: Any] ?? [:]
        let usage = cw["current_usage"] as? [String: Any] ?? [:]
        let tin = (cw["total_input_tokens"] as? NSNumber)?.doubleValue ?? 0
        let tout = (cw["total_output_tokens"] as? NSNumber)?.doubleValue ?? 0
        percent = (cw["used_percentage"] as? NSNumber)?.doubleValue ?? 0
        contextSize = (cw["context_window_size"] as? NSNumber)?.doubleValue ?? 0
        cacheRead = (usage["cache_read_input_tokens"] as? NSNumber)?.doubleValue ?? 0
        agentState = ((s["agent_state"] as? String) ?? "idle").lowercased()
        agentRaw = StateSelector.rawAgent(from: s)
        if let m = s["model"] as? [String: Any] {
            modelName = (m["display_name"] as? String) ?? (m["id"] as? String) ?? ""
        } else {
            modelName = (s["model"] as? String) ?? ""
        }
        totalIn = tin
        totalOut = tout

        // Rate from the delta between samples (real timestamps); reset on session switch/decrease.
        let now = Date()
        let key = "\(agentRaw)|\((s["session_id"] ?? s["conversation_id"]) as? String ?? "")"
        if snapDisplayValues {
            displayIn = tin
            displayOut = tout
            displayRate = 0
            prev = (key, now, tin, tout)
            if menuOpen { syncHeader() }
            return
        }

        if let p = prev, p.key == key, tin >= p.inT, tout >= p.outT {
            let dt = max(now.timeIntervalSince(p.time), 0.1)
            let dIn = tin - p.inT
            let dOut = tout - p.outT
            let sampleInRate = dIn / dt
            let sampleOutRate = dOut / dt
            history.append(Sample(time: now, inRate: sampleInRate, outRate: sampleOutRate))
            flow.recordSample(
                inDelta: dIn,
                outDelta: dOut,
                inRate: sampleInRate,
                outRate: sampleOutRate,
                interval: interval,
                now: now
            )
            syncFlow()
            scheduleFlowExpiry()
        } else if prev != nil {
            history.append(Sample(time: now, inRate: 0, outRate: 0))
            resetFlow()
        }
        prev = (key, now, tin, tout)
        let cutoff = now.addingTimeInterval(-Self.window - 10)
        history.removeAll { $0.time < cutoff }
        if let last = history.last { displayRate += (last.inRate + last.outRate - displayRate) * 0.5 }

        if menuOpen { syncHeader() }
        startSmoothing()
    }

    private var isInputSmoothing: Bool {
        smoothTimer != nil && (totalIn - displayIn) > 0.5
    }

    private var isOutputSmoothing: Bool {
        smoothTimer != nil && (totalOut - displayOut) > 0.5
    }

    private func syncFlow() {
        let now = Date.timeIntervalSinceReferenceDate
        if inputFlowing != flow.inputFlowing { inputFlowing = flow.inputFlowing }
        if outputFlowing != flow.outputFlowing { outputFlowing = flow.outputFlowing }
        if inRate != flow.inRate { inRate = flow.inRate }
        if outRate != flow.outRate { outRate = flow.outRate }

        var nextIn = inputMotion
        nextIn.setActive(inputFlowing, rate: inRate, at: now)
        if nextIn != inputMotion { inputMotion = nextIn }

        var nextOut = outputMotion
        nextOut.setActive(outputFlowing, rate: outRate, at: now)
        if nextOut != outputMotion { outputMotion = nextOut }

        scheduleSettleCompletion(at: now)
    }

    private func resetFlow(immediate: Bool = false) {
        flowTimer?.invalidate()
        flowTimer = nil
        flow.reset()
        if immediate {
            settleTimer?.invalidate()
            settleTimer = nil
            if inputFlowing { inputFlowing = false }
            if outputFlowing { outputFlowing = false }
            if inRate != 0 { inRate = 0 }
            if outRate != 0 { outRate = 0 }
            if inputMotion.isAnimating { inputMotion.reset() }
            if outputMotion.isAnimating { outputMotion.reset() }
        } else {
            syncFlow()
        }
    }

    private func scheduleSettleCompletion(at now: TimeInterval) {
        settleTimer?.invalidate()
        settleTimer = nil
        let remIn = inputMotion.remainingSettleTime(at: now)
        let remOut = outputMotion.remainingSettleTime(at: now)
        let wait: TimeInterval?
        switch (remIn, remOut) {
        case let (a?, b?): wait = min(a, b)
        case let (a?, nil): wait = a
        case let (nil, b?): wait = b
        case (nil, nil): wait = nil
        }
        guard let wait else { return }
        let t = Timer(timeInterval: max(wait + 0.02, 0.02), repeats: false) { [weak self] _ in
            Task { @MainActor in self?.finishSettling() }
        }
        t.tolerance = 0.02
        RunLoop.main.add(t, forMode: .common)
        settleTimer = t
    }

    private func finishSettling() {
        let now = Date.timeIntervalSinceReferenceDate
        var nextIn = inputMotion
        if nextIn.finishSettleIfNeeded(at: now) { inputMotion = nextIn }
        var nextOut = outputMotion
        if nextOut.finishSettleIfNeeded(at: now) { outputMotion = nextOut }
        scheduleSettleCompletion(at: now)
    }

    private func expireFlow(at now: Date = Date()) {
        flow.expire(
            at: now,
            inputSmoothing: isInputSmoothing,
            outputSmoothing: isOutputSmoothing
        )
        syncFlow()
        scheduleFlowExpiry()
    }

    private func scheduleFlowExpiry() {
        flowTimer?.invalidate()
        flowTimer = nil
        guard let deadline = flow.nextExpiry(
            inputSmoothing: isInputSmoothing,
            outputSmoothing: isOutputSmoothing
        ) else { return }
        let wait = max(deadline.timeIntervalSinceNow, 0.05)
        let t = Timer(timeInterval: wait, repeats: false) { [weak self] _ in
            Task { @MainActor in self?.expireFlow() }
        }
        t.tolerance = 0.05
        RunLoop.main.add(t, forMode: .common)
        flowTimer = t
    }

    private func syncHeader() {
        hIn = displayIn; hOut = displayOut; hRate = displayRate; hHistory = history
    }

    // EMA on displayed numbers; the timer stops itself once converged (idle = no timer).
    private func startSmoothing() {
        guard smoothTimer == nil else { return }
        let t = Timer(timeInterval: 0.2, repeats: true) { [weak self] timer in
            Task { @MainActor in
                guard let self else { timer.invalidate(); return }
                self.displayIn += (self.totalIn - self.displayIn) * 0.5
                self.displayOut += (self.totalOut - self.displayOut) * 0.5
                if self.menuOpen { self.syncHeader() }
                if abs(self.totalIn - self.displayIn) < 0.5, abs(self.totalOut - self.displayOut) < 0.5 {
                    self.displayIn = self.totalIn
                    self.displayOut = self.totalOut
                    if self.menuOpen { self.syncHeader() }
                    timer.invalidate()
                    self.smoothTimer = nil
                    if self.flow.isAnyFlowing { self.expireFlow() }
                }
            }
        }
        RunLoop.main.add(t, forMode: .common)
        smoothTimer = t
    }

    // MARK: Expensive data — only while the menu is open

    func setMenuOpen(_ open: Bool) {
        menuOpen = open
        if open { syncHeader(); Task { await fetchToday() } }
    }

    func fetchToday() async {
        guard let rows = await getJSON("/api/stats/daily?days=2") as? [[String: Any]] else { return }
        let fmt = DateFormatter()
        fmt.dateFormat = "yyyy-MM-dd"
        fmt.timeZone = TimeZone(identifier: "UTC")   // server groups by UTC date
        let day = fmt.string(from: Date())
        today = rows.filter { ($0["date"] as? String) == day }.map {
            let tok = (($0["input_tokens"] as? NSNumber)?.doubleValue ?? 0)
                    + (($0["output_tokens"] as? NSNumber)?.doubleValue ?? 0)
            return AgentDay(agent: ($0["agent"] as? String) ?? "?",
                            tokens: tok,
                            cost: ($0["total_cost"] as? NSNumber)?.doubleValue ?? 0)
        }.sorted { $0.cost > $1.cost || ($0.cost == $1.cost && $0.tokens > $1.tokens) }
    }
}
