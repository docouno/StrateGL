# Managed component registration.
DEVKIT_REGISTERED_APPS := workbench
DEVKIT_REGISTERED_PACKAGES := strategl
DEVKIT_DESKTOP_APPS := 
DEVKIT_PACKAGEABLE_PACKAGES := strategl
setup-workbench: setup-node-workspace
check-workbench: check/packages/strategl build/packages/strategl
test-workbench: build/packages/strategl
build-workbench: build/packages/strategl
dev-workbench: build/packages/strategl
setup/packages/strategl: setup-node-workspace
package/packages/strategl: build/packages/strategl
DEVKIT_EXPECTED_PLAN := e38a0590df6d733b31cf6be703ec5e0b06e5fc67c893e50700f4ddbaba7ed3eb
