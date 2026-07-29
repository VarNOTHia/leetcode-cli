class Solution {
public:
    vector<int> twoSum(vector<int>& nums, int target) {
        unordered_map<int, int> seen;

        for (int index = 0; index < static_cast<int>(nums.size()); ++index) {
            const auto match = seen.find(target - nums[index]);
            if (match != seen.end()) {
                return {match->second, index};
            }
            seen[nums[index]] = index;
        }

        return {};
    }
};
