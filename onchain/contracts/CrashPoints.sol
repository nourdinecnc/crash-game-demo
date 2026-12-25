// SPDX-License-Identifier: MIT
pragma solidity >=0.8.24 <0.10.0;

/// @title CrashPoints
/// @notice TESTNET DEMO ONLY. Points have no value, the contract is unaudited,
///         and the crash point comes from a past block hash (see derive()).
///         A real-money version must use an oracle (Chainlink VRF / Pyth Entropy)
///         because a block producer can bias a block hash.
contract CrashPoints {
    uint256 public constant BETTING_WINDOW = 12;        // seconds a round stays open for bets
    uint256 public constant CLAIM_AMOUNT = 1000e18;     // points per faucet claim
    uint256 public constant CLAIM_COOLDOWN = 600;       // seconds between claims
    uint256 public constant BALANCE_CAP = 10000e18;     // points
    uint256 public constant MIN_BET = 10e18;
    uint256 public constant MAX_BET = 1000e18;
    uint256 public constant MAX_MULT_BPS = 1_000_000;   // 100.00x cap
    uint256 public constant GROWTH = 500e14;            // e^0.05 per second, 1e18 fixed point
    uint256 public constant STEPS = 1024;               // (1+x/n)^n approximation of e^x
    uint256 public constant MAX_ELAPSED_MS = 120_000;   // keeps the loop from overflowing

    enum Phase { Idle, Betting, Flying, Ended }

    struct Round {
        uint64 id;
        Phase phase;
        uint64 bettingEndsAt;
        uint64 startedAt;
        uint64 blockNumberUsed;
        uint256 crashBps;
        bytes32 blockHashUsed;
        uint256 totalBets;
        uint32 bettors;
    }

    Round public round;

    mapping(address => uint256) public balance;
    mapping(address => uint256) public lastClaim;
    mapping(uint256 => mapping(address => uint256)) public bets;
    mapping(uint256 => mapping(address => bool)) public cashedOut;

    event Claimed(address indexed player, uint256 amount, uint256 newBalance);
    event RoundOpened(uint256 indexed roundId, uint256 bettingEndsAt);
    event BetPlaced(uint256 indexed roundId, address indexed player, uint256 amount);
    event RoundLocked(uint256 indexed roundId, uint256 blockNumberUsed, bytes32 blockHashUsed, uint256 crashBps, uint256 startedAt);
    event CashedOut(uint256 indexed roundId, address indexed player, uint256 stake, uint256 multiplierBps, uint256 payout);
    event RoundEnded(uint256 indexed roundId, uint256 crashBps);

    // ---------------------------------------------------------------- points

    function claim() external {
        require(block.timestamp >= lastClaim[msg.sender] + CLAIM_COOLDOWN, "claim cooldown");
        lastClaim[msg.sender] = block.timestamp;
        uint256 nb = balance[msg.sender] + CLAIM_AMOUNT;
        if (nb > BALANCE_CAP) nb = BALANCE_CAP;
        balance[msg.sender] = nb;
        emit Claimed(msg.sender, CLAIM_AMOUNT, nb);
    }

    // ----------------------------------------------------------------- rounds

    function openRound() external {
        require(_roundReady(), "round still running");
        _openRound();
    }

    function _roundReady() internal view returns (bool) {
        if (round.phase == Phase.Idle || round.phase == Phase.Ended) return true;
        if (round.phase == Phase.Flying) return currentMultiplierBps() >= round.crashBps;
        return false;
    }

    function _openRound() internal {
        uint64 id = round.id + 1;
        round = Round({
            id: id,
            phase: Phase.Betting,
            bettingEndsAt: uint64(block.timestamp) + uint64(BETTING_WINDOW),
            startedAt: 0,
            blockNumberUsed: 0,
            crashBps: 0,
            blockHashUsed: bytes32(0),
            totalBets: 0,
            bettors: 0
        });
        emit RoundOpened(id, round.bettingEndsAt);
    }

    /// @notice Betting opens a round automatically when none is running, so a
    ///         player never pays for a separate "open" transaction.
    function bet(uint256 amount) external {
        if (_roundReady()) _openRound();
        // an empty round whose window lapsed can be replaced, nothing is at stake
        if (round.phase == Phase.Betting && block.timestamp >= round.bettingEndsAt && round.totalBets == 0) {
            _openRound();
        }
        require(round.phase == Phase.Betting, "not betting");
        require(block.timestamp < round.bettingEndsAt, "betting closed");
        require(amount >= MIN_BET && amount <= MAX_BET, "bad amount");
        require(balance[msg.sender] >= amount, "not enough points");
        balance[msg.sender] -= amount;
        if (bets[round.id][msg.sender] == 0) round.bettors += 1;
        bets[round.id][msg.sender] += amount;
        round.totalBets += amount;
        emit BetPlaced(round.id, msg.sender, amount);
    }

    /// @notice Anyone may lock once the betting window has passed. The crash point
    ///         is fixed from the hash of the block before this transaction.
    function lock() external {
        require(round.phase == Phase.Betting, "not betting");
        require(block.timestamp >= round.bettingEndsAt, "betting still open");
        if (round.totalBets == 0) {
            round.phase = Phase.Ended;
            emit RoundEnded(round.id, 0);
            return;
        }
        bytes32 h = blockhash(block.number - 1);
        uint256 c = derive(round.id, h);
        round.blockHashUsed = h;
        round.blockNumberUsed = uint64(block.number - 1);
        round.crashBps = c;
        round.startedAt = uint64(block.timestamp);
        round.phase = Phase.Flying;
        emit RoundLocked(round.id, round.blockNumberUsed, h, c, round.startedAt);
    }

    function cashOut() external {
        require(round.phase == Phase.Flying, "not flying");
        uint256 stake = bets[round.id][msg.sender];
        require(stake > 0, "no bet this round");
        require(!cashedOut[round.id][msg.sender], "already cashed out");
        uint256 m = currentMultiplierBps();
        require(m < round.crashBps, "crashed");
        cashedOut[round.id][msg.sender] = true;
        uint256 payout = stake * m / 10000;
        balance[msg.sender] += payout;
        emit CashedOut(round.id, msg.sender, stake, m, payout);
    }

    function settle() external {
        require(round.phase == Phase.Flying, "not flying");
        require(currentMultiplierBps() >= round.crashBps, "still flying");
        round.phase = Phase.Ended;
        emit RoundEnded(round.id, round.crashBps);
    }

    // ------------------------------------------------------------------ maths

    /// @notice The whole fairness argument: crash point = 0.97 / (1 - u), where u
    ///         is keccak256(blockHash, roundId) reduced to a fraction.
    function derive(uint256 roundId, bytes32 blockHash) public pure returns (uint256) {
        uint256 u = uint256(keccak256(abi.encodePacked(blockHash, roundId))) % 1e18;
        uint256 denom = 1e18 - u;                  // (0, 1e18]
        uint256 c = (9700 * 1e18) / denom;         // bps, 3% house edge
        if (c < 10000) c = 10000;                  // insta-crash floor at 1.00x
        if (c > MAX_MULT_BPS) c = MAX_MULT_BPS;    // 100x cap
        return c;
    }

    function multiplierBps(uint256 elapsedMs) public pure returns (uint256) {
        if (elapsedMs > MAX_ELAPSED_MS) elapsedMs = MAX_ELAPSED_MS;
        uint256 x = elapsedMs * GROWTH / 1000;
        uint256 step = x / STEPS;
        uint256 acc = 1e18;
        for (uint256 i = 0; i < STEPS; i++) {
            acc = acc * (1e18 + step) / 1e18;
        }
        return acc / 1e14;
    }

    function currentMultiplierBps() public view returns (uint256) {
        if (round.phase != Phase.Flying) return 10000;
        return multiplierBps(uint256(block.timestamp - round.startedAt) * 1000);
    }

    function betOf(address player) external view returns (uint256) {
        return bets[round.id][player];
    }

    function hasCashedOut(address player) external view returns (bool) {
        return cashedOut[round.id][player];
    }
}
