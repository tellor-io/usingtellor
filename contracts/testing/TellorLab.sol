// SPDX-License-Identifier: MIT
pragma solidity 0.8.19;

import "../interfaces/ITellorDataBridge.sol";
import { ITellorDataBank } from "../interfaces/ITellorDataBank.sol";

/**
 * @author Tellor Inc.
 * @title TellorLab
 * @notice Test bank with the TellorDataBank read interface and no bridge checks.
 * @dev Appends reports for Shepherd spot and TWAP sources. Relay lookup and TWAP
 * arithmetic match TellorDataBank. Update functions skip attestation verification
 * and admission policy. Not for production use.
 */
contract TellorLab is ITellorDataBank {
    // Storage
    // Index-aligned with data; units are price * aggregate milliseconds.
    mapping(bytes32 => uint256[]) public cumulativePrice;
    mapping(bytes32 => AggregateData[]) public data; // queryId -> array of aggregate data

    // Events
    event OracleUpdated(bytes32 indexed queryId, OracleAttestationData attestData);

    // Errors
    error InvalidTwapWindow();

    // Functions
    /**
     * @notice Appends oracle data without bridge verification.
     * @param _attestData Oracle attestation and report to store.
     * @dev Validator set and signatures are ignored. The previous value must abi-decode
     * as a uint256 once history exists, because it updates the cumulative price.
     */
    function updateOracleData(
        OracleAttestationData calldata _attestData,
        Validator[] calldata /* _currentValidatorSet */,
        Signature[] calldata /* _sigs */
    ) public {
        _appendAggregate(
            _attestData.queryId,
            AggregateData(
                _attestData.report.value,
                _attestData.report.aggregatePower,
                _attestData.report.timestamp,
                _attestData.attestationTimestamp,
                block.timestamp
            )
        );
        emit OracleUpdated(_attestData.queryId, _attestData);
    }

    /**
     * @notice Appends a value using the previous block as its aggregate time.
     * @param _queryId Feed to update.
     * @param _value ABI-encoded uint256 price. A later append decodes the previous value.
     */
    function updateOracleDataLab(bytes32 _queryId, bytes memory _value) external {
        // aggregate timestamp from tellor is in milliseconds
        uint256 _aggregateTimestamp = (block.timestamp - 1) * 1000;
        _appendAggregate(
            _queryId,
            AggregateData(_value, 0, _aggregateTimestamp, _aggregateTimestamp, block.timestamp)
        );
        emit OracleUpdated(
            _queryId,
            OracleAttestationData(_queryId, ReportData(_value, _aggregateTimestamp, 0, 0, 0, 0), _aggregateTimestamp)
        );
    }

    // Getter functions
    /**
     * @notice Returns the stored aggregate for a query ID and index.
     * @param _queryId Feed whose stored aggregate is requested.
     * @param _index Zero-based aggregate index; out-of-range access reverts.
     * @return _aggregateData Stored report with aggregate/attestation times in milliseconds and relay time in seconds.
     */
    function getAggregateByIndex(
        bytes32 _queryId,
        uint256 _index
    ) external view override returns (AggregateData memory _aggregateData) {
        return data[_queryId][_index];
    }

    /**
     * @notice Returns the number of stored aggregates for a query ID.
     * @param _queryId Feed whose stored aggregates are counted.
     * @return Number of aggregates stored for the feed.
     */
    function getAggregateValueCount(bytes32 _queryId) external view override returns (uint256) {
        return data[_queryId].length;
    }

    /**
     * @notice Returns the newest stored aggregate for a query ID, or an empty struct if none exists.
     * @param _queryId Feed whose newest stored aggregate is requested.
     * @return _aggregateData Newest stored aggregate, or an empty struct if none exists.
     */
    function getCurrentAggregateData(
        bytes32 _queryId
    ) external view override returns (AggregateData memory _aggregateData) {
        return _getCurrentAggregateData(_queryId);
    }

    /**
     * @notice Returns the newest stored relay whose EVM relay time is strictly before _timestamp.
     * @param _queryId Feed whose relay history is searched.
     * @param _timestamp Exclusive EVM relay-time cutoff in seconds.
     * @return _found Whether a relay exists strictly before the cutoff.
     * @return _aggregateData Matching relay, or an empty struct if none exists.
     */
    function getRelayBefore(
        bytes32 _queryId,
        uint256 _timestamp
    ) external view override returns (bool _found, AggregateData memory _aggregateData) {
        (bool _indexFound, uint256 _index) = _getIndexForRelayBefore(_queryId, _timestamp);
        if (!_indexFound) {
            return (false, AggregateData(bytes(""), 0, 0, 0, 0));
        }
        return (true, data[_queryId][_index]);
    }

    /**
     * @notice Returns a preceding TWAP and the actual wider interval used to calculate it.
     * @dev Availability describes computable history, not acceptable sampling or freshness.
     * The endpoint price has zero weight. A zero minimum window reverts.
     * @param _queryId Feed whose stored history supplies the average.
     * @param _relayCutoffSeconds Exclusive EVM relay-time cutoff in seconds.
     * @param _minWindowMs Positive minimum aggregate-time interval in milliseconds.
     * @return _available Whether the requested interval can be computed from stored history.
     * @return _twap Average and metadata for the actual interval.
     */
    function getTwapBefore(
        bytes32 _queryId,
        uint256 _relayCutoffSeconds,
        uint256 _minWindowMs
    ) external view override returns (bool _available, TwapData memory _twap) {
        (_available, _twap.startIndex, _twap.endIndex, _twap.value) = _getTwapBefore(
            _queryId,
            _relayCutoffSeconds,
            _minWindowMs
        );
        if (!_available) return (false, _twap);

        _twap.startTimestamp = data[_queryId][_twap.startIndex].aggregateTimestamp;
        _twap.endTimestamp = data[_queryId][_twap.endIndex].aggregateTimestamp;
        _twap.observationCount = _twap.endIndex - _twap.startIndex;
    }

    // Internal functions
    /**
     * @dev Appends one aggregate and the cumulative price-time integral through the previous report.
     * @param _queryId Feed to extend.
     * @param _aggregate Report to store. Its timestamp must exceed the previous aggregate timestamp.
     */
    function _appendAggregate(bytes32 _queryId, AggregateData memory _aggregate) internal {
        uint256 _count = data[_queryId].length;
        uint256 _cumulative;
        if (_count > 0) {
            AggregateData storage _previous = data[_queryId][_count - 1];
            _cumulative =
                cumulativePrice[_queryId][_count - 1] +
                abi.decode(_previous.value, (uint256)) *
                (_aggregate.aggregateTimestamp - _previous.aggregateTimestamp);
        }
        cumulativePrice[_queryId].push(_cumulative);
        data[_queryId].push(_aggregate);
    }

    /**
     * @dev Returns the newest stored aggregate, or an empty struct if no history exists.
     * @param _queryId Feed whose newest stored aggregate is requested.
     * @return _aggregateData Newest stored aggregate, or an empty struct if none exists.
     */
    function _getCurrentAggregateData(bytes32 _queryId) internal view returns (AggregateData memory _aggregateData) {
        if (data[_queryId].length == 0) {
            return (AggregateData(bytes(""), 0, 0, 0, 0));
        }
        _aggregateData = data[_queryId][data[_queryId].length - 1];
        return _aggregateData;
    }

    /**
     * @dev Binary search for the newest index with relayTimestamp strictly before _timestamp.
     * @param _queryId Feed whose relay history is searched.
     * @param _timestamp Exclusive EVM relay-time cutoff in seconds.
     * @return _found Whether an eligible relay exists.
     * @return _index Newest eligible relay index, or zero when _found is false.
     */
    function _getIndexForRelayBefore(
        bytes32 _queryId,
        uint256 _timestamp
    ) internal view returns (bool _found, uint256 _index) {
        uint256 _count = data[_queryId].length;
        if (_count == 0 || data[_queryId][0].relayTimestamp >= _timestamp) {
            return (false, 0);
        }

        uint256 _end = _count - 1;
        if (data[_queryId][_end].relayTimestamp < _timestamp) {
            return (true, _end);
        }

        uint256 _start;
        while (_start < _end) {
            uint256 _middle = (_start + _end + 1) / 2;
            if (data[_queryId][_middle].relayTimestamp < _timestamp) {
                _start = _middle;
            } else {
                _end = _middle - 1;
            }
        }
        return (true, _start);
    }

    /**
     * @dev Computes a wider-interval reference from stored history, without coverage policy.
     * Missing history returns an entirely empty result. Returned indices identify the actual
     * interval in data; only prices before end carry weight.
     * @param _queryId Feed whose stored history supplies the average.
     * @param _relayCutoffSeconds Exclusive EVM relay-time cutoff in seconds.
     * @param _minWindowMs Positive minimum aggregate-time interval in milliseconds.
     * @return _available Whether the requested interval can be computed.
     * @return _startIndex Inclusive interval-start index, or zero if unavailable.
     * @return _endIndex Interval-end index whose price has zero weight, or zero if unavailable.
     * @return _value Raw time-weighted average rounded down, or zero if unavailable.
     */
    function _getTwapBefore(
        bytes32 _queryId,
        uint256 _relayCutoffSeconds,
        uint256 _minWindowMs
    ) internal view returns (bool _available, uint256 _startIndex, uint256 _endIndex, uint256 _value) {
        if (_minWindowMs == 0) revert InvalidTwapWindow();
        (_available, _endIndex) = _getIndexForRelayBefore(_queryId, _relayCutoffSeconds);
        if (!_available) return (false, 0, 0, 0);

        uint256 _endTimestamp = data[_queryId][_endIndex].aggregateTimestamp;
        if (_endTimestamp < _minWindowMs) return (false, 0, 0, 0);
        uint256 _target = _endTimestamp - _minWindowMs;
        if (data[_queryId][0].aggregateTimestamp > _target) return (false, 0, 0, 0);

        uint256 _upper = _endIndex;
        // The first observation is eligible. Keep the newest eligible start inside [_startIndex, _upper].
        // Rounding the midpoint up ensures progress when only two indices remain.
        while (_startIndex < _upper) {
            uint256 _middle = _startIndex + (_upper - _startIndex + 1) / 2;
            if (data[_queryId][_middle].aggregateTimestamp <= _target) {
                _startIndex = _middle;
            } else {
                _upper = _middle - 1;
            }
        }

        // Positive minimum window guarantees _startIndex < _endIndex and a nonzero denominator.
        // Cumulative subtraction excludes the endpoint price; division floors the wider average.
        uint256 _weightedSum = cumulativePrice[_queryId][_endIndex] - cumulativePrice[_queryId][_startIndex];
        uint256 _duration = _endTimestamp - data[_queryId][_startIndex].aggregateTimestamp;
        return (true, _startIndex, _endIndex, _weightedSum / _duration);
    }
}
