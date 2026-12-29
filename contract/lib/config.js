'use strict';

// Part of the chaincode package, so changing these needs approval from the channel's organisations.
module.exports = {
    // Issues the certificates of workspace owners, overseers and the public reader. Owners carry the role "regulator",
    // which is what the first owner was.
    REGULATOR_MSP: 'Org1MSP',
    ROLE_ATTR: 'trace.role',
    PARTICIPANT_ATTR: 'trace.participant',
    // Missing on certificates from before workspaces, which belong to the original one.
    WORKSPACE_ATTR: 'trace.workspace',
};
