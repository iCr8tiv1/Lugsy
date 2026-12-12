import { createMemoryTenancy } from '../src/testing';
import { tenancyContract } from './tenancy.contract';

tenancyContract('in-memory', async (fixture) => createMemoryTenancy(fixture));
