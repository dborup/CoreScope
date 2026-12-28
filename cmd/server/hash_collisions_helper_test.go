package main

// hashCollisionsOnly is computeHashCollisions without the #1787
// prefix-partner index, for tests that read only the collision analytics.
func (s *PacketStore) hashCollisionsOnly(region, area string) map[string]interface{} {
	res, _ := s.computeHashCollisions(region, area)
	return res
}
