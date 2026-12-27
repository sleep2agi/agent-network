# PR-5 #146 rename family — 14-case Docker matrix
#
# Build once: `make build`
# Run all 14: `make all`
# Run one:   `make case-N` (1..14)
# Clean:     `make clean`

IMAGE ?= anet-pr5-rename:dev
RUN := docker run --rm --init --network none --user 1001:1001 --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,size=512m,mode=1777
CASES := 1 2 3 4 5 6 7 8 9 10 11 12 13 14

.PHONY: build all clean $(addprefix case-,$(CASES))

build:
	docker build --build-arg SOURCE_COMMIT=$$(git rev-parse HEAD) \
	  --build-arg RUNSH_BLOB=$$(git rev-parse HEAD:tests/test-rename-identity/run.sh) \
	  -f tests/test-rename-identity/Dockerfile -t $(IMAGE) .

all:
	$(RUN) $(IMAGE)

$(addprefix case-,$(CASES)):
	$(RUN) $(IMAGE) $(@:case-=%)

clean:
	docker rmi $(IMAGE)
